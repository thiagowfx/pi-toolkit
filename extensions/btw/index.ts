/**
 * btw: ask a side question without touching the conversation.
 *
 *   /btw <question>   answer in a scrollable overlay above the editor
 *   /btw              re-open the last answer
 *
 * The question and the answer never enter the transcript, the session, or
 * the LLM context. The request goes to the cheapest available model with a
 * fresh session ID (the same rules as session-recap), so it never touches
 * the conversation's continuation state or prompt cache. The session context
 * rides along read-only, so questions about the current work still land.
 */

import { uuidv7, type Api, type Model } from "@earendil-works/pi-ai";
import {
	buildSessionContext,
	convertToLlm,
	getMarkdownTheme,
	serializeConversation,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Markdown,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type TUI,
} from "@earendil-works/pi-tui";

const WIDGET_KEY = "btw";
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ANSWER_CHARS = 20_000;
// Same budget as session-recap: the head keeps the original goal, the tail
// keeps the current state.
const MAX_CONVERSATION_CHARS = 60_000;
const CONVERSATION_HEAD_CHARS = 4_000;
// Overlay size, in percent of the terminal.
const OVERLAY_WIDTH_PCT = 85;
const OVERLAY_HEIGHT_PCT = 85;

const ICON = "※ ";
const LABEL = `${ICON}btw: `;
const LOADING_FRAMES = ["⡿", "⣟", "⣯", "⣷", "⣾", "⣽", "⣻", "⢿"] as const;
const LOADING_INTERVAL_MS = 70;

const SYSTEM_PROMPT = `You answer quick side questions for the user of an AI coding agent.
The user is mid-task; this question is an aside, not new work.
You get the current session context below. Use it when the question touches the session; otherwise answer from general knowledge.
Answer briefly and directly. Plain markdown: short paragraphs, lists, \`code\` for identifiers. No headings.
Never suggest running tools or starting work. You only answer.`;

interface State {
	sessionActive: boolean;
	busy: boolean;
	abortController?: AbortController;
	lastQuestion: string;
	lastAnswer: string;
}

function createState(): State {
	return {
		sessionActive: false,
		busy: false,
		abortController: undefined,
		lastQuestion: "",
		lastAnswer: "",
	};
}

// --- Terminal-output sanitization -------------------------------------------
// Model output is rendered raw by the terminal, so control sequences must go.
// Same port of @tifan/pi-recap's sanitize.ts as session-recap, markdown
// variant: newlines and list markers survive.

const ESC = 0x1b;
const BEL = 0x07;
const ST = 0x9c;

function isControlCharacter(code: number): boolean {
	return (code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f);
}

function isWhitespaceControl(code: number): boolean {
	return code === 0x09 || code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d;
}

function skipCsiSequence(text: string, startIndex: number): number {
	for (let index = startIndex; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code >= 0x40 && code <= 0x7e) return index + 1;
	}
	return text.length;
}

function skipStringControl(text: string, startIndex: number): number {
	for (let index = startIndex; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code === BEL || code === ST) return index + 1;
		if (code === ESC && text.charCodeAt(index + 1) === 0x5c) return index + 2;
	}
	return text.length;
}

function skipEscapeSequence(text: string, escapeIndex: number): number {
	const nextCode = text.charCodeAt(escapeIndex + 1);
	if (Number.isNaN(nextCode)) return escapeIndex + 1;

	switch (nextCode) {
		case 0x5b:
			return skipCsiSequence(text, escapeIndex + 2);
		case 0x5d:
		case 0x50:
		case 0x58:
		case 0x5e:
		case 0x5f:
			return skipStringControl(text, escapeIndex + 2);
		default:
			if (nextCode === 0x20 || nextCode === 0x23 || nextCode === 0x25 || (nextCode >= 0x28 && nextCode <= 0x2f)) {
				return Math.min(text.length, escapeIndex + 3);
			}
			return Math.min(text.length, escapeIndex + 2);
	}
}

function truncatePrintableText(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	const chars = Array.from(text);
	if (chars.length <= maxChars) return text;
	if (maxChars === 1) return "…";
	return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function sanitizeAnswerText(text: string, maxChars = MAX_ANSWER_CHARS): string {
	let stripped = "";

	for (let index = 0; index < text.length; ) {
		const code = text.charCodeAt(index);

		if (code === ESC) {
			index = skipEscapeSequence(text, index);
			continue;
		}

		if (code === 0x9b) {
			index = skipCsiSequence(text, index + 1);
			continue;
		}

		if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
			index = skipStringControl(text, index + 1);
			continue;
		}

		if (isControlCharacter(code)) {
			stripped += code === 0x0a ? "\n" : " ";
			index++;
			continue;
		}

		stripped += text[index];
		index++;
	}

	const collapsed = stripped
		.split("\n")
		.map((line) => line.replace(/[^\S\n]+/gu, " ").trimEnd())
		.join("\n")
		.replace(/\n{3,}/gu, "\n\n")
		.trim();
	return truncatePrintableText(collapsed, maxChars);
}

function padToWidth(text: string, width: number): string {
	const fitted = truncateToWidth(text, width, "…");
	return fitted + " ".repeat(Math.max(0, width - visibleWidth(fitted)));
}

// --- Loading widget ----------------------------------------------------------

class LoadingLine implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly timer: ReturnType<typeof setInterval>;
	private frameIndex = 0;

	constructor(tui: TUI, theme: Theme) {
		this.tui = tui;
		this.theme = theme;
		this.timer = setInterval(() => {
			this.frameIndex++;
			this.tui.requestRender();
		}, LOADING_INTERVAL_MS);
	}

	dispose(): void {
		clearInterval(this.timer);
	}

	invalidate(): void {}

	render(width: number): string[] {
		const frame = LOADING_FRAMES[this.frameIndex % LOADING_FRAMES.length] ?? LOADING_FRAMES[0];
		return [truncateToWidth(this.theme.fg("dim", `${LABEL}${frame} asking…`), width)];
	}
}

function showLoadingWidget(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => new LoadingLine(tui, theme));
}

function hideWidget(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setWidget(WIDGET_KEY, undefined);
}

// --- Model --------------------------------------------------------------------

// Side questions are input-heavy (the whole conversation in, a paragraph out),
// so input price decides. On a tie, non-Google providers win (user
// preference), then output price decides. Same rules as session-recap.
function isGoogleModel(model: Model<Api>): boolean {
	return /google|gemini/i.test(model.provider);
}

function cheapestAvailableModel(ctx: ExtensionContext): Model<Api> | undefined {
	const available = ctx.modelRegistry.getAvailable();
	if (available.length === 0) return ctx.model;
	return available.reduce((cheapest, m) => {
		if (m.cost.input !== cheapest.cost.input) return m.cost.input < cheapest.cost.input ? m : cheapest;
		if (isGoogleModel(m) !== isGoogleModel(cheapest)) return isGoogleModel(m) ? cheapest : m;
		return m.cost.output < cheapest.cost.output ? m : cheapest;
	});
}

function capConversation(text: string): string {
	if (text.length <= MAX_CONVERSATION_CHARS) return text;
	const head = text.slice(0, CONVERSATION_HEAD_CHARS);
	const tail = text.slice(CONVERSATION_HEAD_CHARS - MAX_CONVERSATION_CHARS);
	return `${head}\n[...]\n${tail}`;
}

function buildConversationText(ctx: ExtensionContext): string {
	const { messages } = buildSessionContext(ctx.sessionManager.getBranch());
	return capConversation(serializeConversation(convertToLlm(messages)));
}

function extractText(content: readonly { type: string; text?: string }[]): string {
	return content
		.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n");
}

// --- Extension -----------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	const state = createState();
	let ui: ExtensionContext["ui"] | undefined;
	let mode: ExtensionContext["mode"] | undefined;
	let closeOverlay: (() => void) | undefined;

	const renderAnswer = (
		theme: Theme,
		width: number,
		rows: number,
		question: string,
		bodyLines: string[],
		offset: number,
	): string[] => {
		const inner = Math.max(10, width - 4);
		const border = (text: string) => theme.fg("border", text);
		const row = (text = "") => `${border("│")} ${padToWidth(text, inner)} ${border("│")}`;

		const title = ` ${ICON}btw `;
		const top = `╭─${theme.fg("accent", truncateToWidth(title, inner, "…"))}`;
		const lines = [top + border(`${"─".repeat(Math.max(0, width - 1 - visibleWidth(top)))}╮`)];
		lines.push(...wrapTextWithAnsi(theme.fg("muted", question), inner).slice(0, 3).map(row));
		lines.push(border(`├${"─".repeat(width - 2)}┤`));

		const budget = Math.max(3, Math.floor((rows * OVERLAY_HEIGHT_PCT) / 100) - lines.length - 3);
		const slice = bodyLines.slice(offset, offset + budget);
		lines.push(...slice.map(row));
		for (let i = slice.length; i < budget; i++) lines.push(row());

		lines.push(border(`├${"─".repeat(width - 2)}┤`));
		const position =
			bodyLines.length > budget ? ` · ${offset + 1}-${Math.min(offset + budget, bodyLines.length)}/${bodyLines.length}` : "";
		lines.push(row(theme.fg("dim", `esc close · ↑/↓ scroll${position}`)));
		lines.push(border(`╰${"─".repeat(width - 2)}╯`));
		return lines;
	};

	const showAnswer = (question: string, answer: string): void => {
		if (!ui || mode !== "tui") return;
		closeOverlay?.();
		void ui
			.custom<void>(
				(t, theme, keybindings, done) => {
					let offset = 0;
					let bodyWidth = -1;
					let bodyLines: string[] = [];
					let lastBudget = 3;
					closeOverlay = () => {
						closeOverlay = undefined;
						done();
					};
					return {
						render: (width: number) => {
							const inner = Math.max(10, width - 4);
							if (bodyWidth !== inner) {
								bodyWidth = inner;
								bodyLines = new Markdown(answer, 0, 0, getMarkdownTheme()).render(inner);
							}
							const rows = t.terminal.rows;
							lastBudget = Math.max(3, Math.floor((rows * OVERLAY_HEIGHT_PCT) / 100) - 8);
							offset = Math.max(0, Math.min(offset, bodyLines.length - lastBudget));
							return renderAnswer(theme, width, rows, question, bodyLines, offset);
						},
						handleInput: (data: string) => {
							if (keybindings.matches(data, "tui.select.cancel") || data === "q") {
								closeOverlay?.();
								return;
							}
							const page = lastBudget;
							if (data === "\x1b[A" || data === "k") offset -= 1;
							else if (data === "\x1b[B" || data === "j") offset += 1;
							else if (data === "\x1b[5~") offset -= page;
							else if (data === "\x1b[6~") offset += page;
							else if (data === "g") offset = 0;
							else if (data === "G") offset = bodyLines.length;
							else return;
							t.requestRender();
						},
						invalidate: () => {
							bodyWidth = -1;
						},
					};
				},
				{
					overlay: true,
					overlayOptions: { anchor: "center", width: `${OVERLAY_WIDTH_PCT}%`, maxHeight: `${OVERLAY_HEIGHT_PCT}%` },
				},
			)
			.finally(() => {
				closeOverlay = undefined;
			});
	};

	const ask = async (question: string, ctx: ExtensionContext): Promise<void> => {
		if (state.busy) {
			ctx.ui.notify("btw: still answering the previous question", "warning");
			return;
		}
		const model = cheapestAvailableModel(ctx);
		if (!model) {
			ctx.ui.notify("btw: no model available", "warning");
			return;
		}

		state.busy = true;
		const controller = new AbortController();
		state.abortController = controller;
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
		showLoadingWidget(ctx);

		try {
			const conversation = buildConversationText(ctx);
			const text = conversation.trim()
				? `## Question\n${question}\n\n## Current Session Context\n${conversation}`
				: question;
			const response = await ctx.modelRegistry
				.streamSimple(
					model,
					{
						systemPrompt: SYSTEM_PROMPT,
						messages: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }],
					},
					{
						reasoning: "low",
						maxTokens: 2048,
						maxRetries: 0,
						cacheRetention: "none",
						disableContinuation: true,
						sessionId: uuidv7(),
						timeoutMs: REQUEST_TIMEOUT_MS,
						signal,
					},
				)
				.result();

			if (!state.sessionActive || controller.signal.aborted) return;

			// Provider/auth failures resolve with stopReason "error" rather than throwing.
			if (response.stopReason === "error" || response.stopReason === "aborted") {
				hideWidget(ctx);
				ctx.ui.notify(
					`btw: ${response.errorMessage ?? `request ${response.stopReason}`} (${model.provider}/${model.id})`,
					"error",
				);
				return;
			}

			const answer = sanitizeAnswerText(extractText(response.content));
			hideWidget(ctx);
			if (!answer) {
				ctx.ui.notify("btw: model returned an empty answer", "warning");
				return;
			}
			state.lastQuestion = question;
			state.lastAnswer = answer;
			showAnswer(question, answer);
		} catch (error) {
			if (!state.sessionActive || controller.signal.aborted) return;
			hideWidget(ctx);
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`btw: ${message}`, "error");
		} finally {
			if (state.abortController === controller) state.abortController = undefined;
			state.busy = false;
		}
	};

	pi.registerCommand("btw", {
		description: "Ask a side question; the answer shows in an overlay and never enters the conversation",
		handler: async (args, ctx) => {
			const question = args.trim();
			if (!question) {
				if (state.lastAnswer) {
					showAnswer(state.lastQuestion, state.lastAnswer);
				} else {
					ctx.ui.notify("usage: /btw <question>", "info");
				}
				return;
			}
			closeOverlay?.();
			await ask(question, ctx);
		},
	});

	pi.on("session_start", (_event, ctx) => {
		state.sessionActive = true;
		state.lastQuestion = "";
		state.lastAnswer = "";
		state.abortController?.abort();
		state.abortController = undefined;
		ui = ctx.hasUI ? ctx.ui : undefined;
		mode = ctx.mode;
		hideWidget(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		state.sessionActive = false;
		state.abortController?.abort();
		state.abortController = undefined;
		closeOverlay?.();
		hideWidget(ctx);
	});
}
