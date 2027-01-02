/**
 * btw: ask a side question without touching the conversation.
 *
 *   /btw <question>   answer in a widget above the editor, cleared on your next message
 *   /btw              show the last answer again
 *
 * The question and the answer never enter the transcript, the session, or
 * the LLM context. The request goes to the cheapest available model with a
 * fresh session ID (the same rules as session-recap), so it never touches
 * the conversation's continuation state or prompt cache. When that model
 * fails after its provider retries are exhausted, one fallback attempt runs
 * with the next-cheapest model. The session context rides along read-only,
 * so questions about the current work still land.
 *
 * Follow-ups see the earlier asides. That history lives in memory only, and
 * your next message clears it together with the widget.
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
	oklchColor,
	truncateToWidth,
	visibleWidth,
	type Color,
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
// Answers are brief by prompt, but a rambling model must not push the
// editor off screen. Past this, the widget ends with an ellipsis line.
const MAX_WIDGET_LINES = 8;

const ICON = "※ ";
const LABEL = `${ICON}btw: `;
// The aside gets its own hue so the widget reads at a glance: orange, which
// no theme token uses. Dark/light variants keep the contrast on both
// appearances.
const BTW_COLOR_DARK = oklchColor(0.78, 0.14, 60);
const BTW_COLOR_LIGHT = oklchColor(0.55, 0.16, 60);

function btwColor(theme: Theme): Color {
	return theme.appearance === "light" ? BTW_COLOR_LIGHT : BTW_COLOR_DARK;
}

// Print and JSON modes have no UI and ctx.ui.notify() is a no-op there.
function report(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else console.error(`[btw] ${message}`);
}
const LOADING_FRAMES = ["⡿", "⣟", "⣯", "⣷", "⣾", "⣽", "⣻", "⢿"] as const;
const LOADING_INTERVAL_MS = 70;

const SYSTEM_PROMPT = `You answer quick side questions for the user of an AI coding agent.
The user is mid-task; this question is an aside, not new work.
You get the current session context below, and any earlier side questions with your answers. Use it when the question touches the session; otherwise answer from general knowledge.
Answer briefly and directly. Plain markdown: short paragraphs, lists, \`code\` for identifiers. No headings.
Never suggest running tools or starting work. You only answer.`;

interface State {
	sessionActive: boolean;
	busy: boolean;
	abortController?: AbortController;
	lastAnswer: string;
	history: { question: string; answer: string }[];
}

function createState(): State {
	return {
		sessionActive: false,
		busy: false,
		abortController: undefined,
		lastAnswer: "",
		history: [],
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

// --- Widget ------------------------------------------------------------------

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
		const line = `${this.theme.style(LABEL, { fg: btwColor(this.theme) })}${this.theme.fg("dim", `${frame} asking…`)}`;
		return [truncateToWidth(line, width)];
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

// The answer renders as markdown, indented under the label, and clears when
// the user sends a message. Lines are cached per width; invalidate() drops
// the cache after a resize.
class AnswerLines implements Component {
	private readonly theme: Theme;
	private readonly answer: string;
	private cacheWidth = -1;
	private cacheLines: readonly string[] = [];

	constructor(theme: Theme, answer: string) {
		this.theme = theme;
		this.answer = answer;
	}

	invalidate(): void {
		this.cacheWidth = -1;
	}

	render(width: number): string[] {
		const indent = " ".repeat(visibleWidth(ICON));
		const contentWidth = Math.max(1, width - indent.length);
		if (this.cacheWidth !== contentWidth) {
			this.cacheWidth = contentWidth;
			// Muted base text marks the answer as an aside; the markdown theme's
			// accents (code spans, links) still apply on top.
			this.cacheLines = new Markdown(this.answer, 0, 0, getMarkdownTheme(), {
				color: (text) => this.theme.fg("muted", text),
			}).render(contentWidth);
		}
		let lines = this.cacheLines;
		let truncated = false;
		if (lines.length > MAX_WIDGET_LINES) {
			lines = lines.slice(0, MAX_WIDGET_LINES);
			truncated = true;
		}
		const color = btwColor(this.theme);
		const label = `${this.theme.style(ICON, { fg: color })}${this.theme.style("btw:", { fg: color, bold: true })} `;
		const rendered = lines.map((line, index) => {
			const prefix = index === 0 ? label : indent;
			return truncateToWidth(`${prefix}${line}`, width);
		});
		if (truncated) rendered.push(truncateToWidth(this.theme.fg("dim", `${indent}…`), width));
		return rendered;
	}
}

function showAnswerWidget(ctx: ExtensionContext, answer: string): void {
	if (!ctx.hasUI) return;
	ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => new AnswerLines(theme, answer));
}

// --- Model --------------------------------------------------------------------

// Side questions are input-heavy (the whole conversation in, a paragraph out),
// so input price decides. On a tie, non-Google providers win (user
// preference), then output price decides. Same rules as session-recap.
function isGoogleModel(model: Model<Api>): boolean {
	return /google|gemini/i.test(model.provider);
}

function cheapestOf(models: Model<Api>[]): Model<Api> {
	return models.reduce((cheapest, m) => {
		if (m.cost.input !== cheapest.cost.input) return m.cost.input < cheapest.cost.input ? m : cheapest;
		if (isGoogleModel(m) !== isGoogleModel(cheapest)) return isGoogleModel(m) ? cheapest : m;
		return m.cost.output < cheapest.cost.output ? m : cheapest;
	});
}

function cheapestAvailableModel(ctx: ExtensionContext): Model<Api> | undefined {
	const available = ctx.modelRegistry.getAvailable();
	if (available.length === 0) return ctx.model;
	return cheapestOf(available);
}

// A single-provider outage must not break side questions: when the cheapest
// model fails, one fallback attempt runs with the next-cheapest model.
function fallbackModel(ctx: ExtensionContext, exclude: Model<Api>): Model<Api> | undefined {
	const available = ctx.modelRegistry
		.getAvailable()
		.filter((m) => m.provider !== exclude.provider || m.id !== exclude.id);
	if (available.length === 0) return undefined;
	return cheapestOf(available);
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

	const ask = async (question: string, ctx: ExtensionContext): Promise<void> => {
		if (state.busy) {
			report(ctx, "still answering the previous question", "warning");
			return;
		}
		const model = cheapestAvailableModel(ctx);
		if (!model) {
			report(ctx, "no model available", "warning");
			return;
		}

		state.busy = true;
		// Provider retries follow the session's retry settings instead of a
		// hardcoded value, so btw answers behave like any other pi request.
		const retry = pi.getSettings().retry;
		const maxRetries = retry?.enabled === false ? 0 : retry?.provider?.maxRetries;

		const controller = new AbortController();
		state.abortController = controller;
		showLoadingWidget(ctx);

		const fallback = fallbackModel(ctx, model);
		const candidates = fallback ? [model, fallback] : [model];

		const conversation = buildConversationText(ctx);
		const earlier = state.history.map((h) => `Q: ${h.question}\nA: ${h.answer}`).join("\n\n");
		const sections = [`## Question\n${question}`];
		if (earlier) sections.push(`## Earlier Side Questions\n${earlier}`);
		if (conversation.trim()) sections.push(`## Current Session Context\n${conversation}`);
		const text = sections.join("\n\n");

		const attempt = (m: Model<Api>) => {
			const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
			return ctx.modelRegistry
				.streamSimple(
					m,
					{
						systemPrompt: SYSTEM_PROMPT,
						messages: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }],
					},
					{
						reasoning: "low",
						maxTokens: 2048,
						maxRetries,
						maxRetryDelayMs: retry?.provider?.maxRetryDelayMs,
						cacheRetention: "none",
						disableContinuation: true,
						sessionId: uuidv7(),
						timeoutMs: REQUEST_TIMEOUT_MS,
						signal,
					},
				)
				.result();
		};

		let response: Awaited<ReturnType<typeof attempt>> | undefined;
		let failedModel: Model<Api> | undefined;
		let lastError: string | undefined;

		try {
			for (const candidate of candidates) {
				try {
					response = await attempt(candidate);
				} catch (error) {
					if (!state.sessionActive || controller.signal.aborted) return;
					failedModel = candidate;
					lastError = error instanceof Error ? error.message : String(error);
					response = undefined;
					continue;
				}

				if (!state.sessionActive || controller.signal.aborted) return;

				// Provider/auth failures resolve with stopReason "error" rather than throwing.
				if (response.stopReason === "error" || response.stopReason === "aborted") {
					failedModel = candidate;
					lastError = response.errorMessage ?? `request ${response.stopReason}`;
					response = undefined;
					continue;
				}
				break;
			}

			if (!response) {
				hideWidget(ctx);
				report(
					ctx,
					`${lastError ?? "request failed"} (${failedModel?.provider}/${failedModel?.id})`,
					"error",
				);
				return;
			}

			const answer = sanitizeAnswerText(extractText(response.content));
			hideWidget(ctx);
			if (!answer) {
				report(ctx, "model returned an empty answer", "warning");
				return;
			}
			state.lastAnswer = answer;
			state.history.push({ question, answer });
			// Headless the widget never shows; the answer would be lost.
			if (ctx.hasUI) showAnswerWidget(ctx, answer);
			else console.error(answer);
		} catch (error) {
			if (!state.sessionActive || controller.signal.aborted) return;
			hideWidget(ctx);
			const message = error instanceof Error ? error.message : String(error);
			report(ctx, message, "error");
		} finally {
			if (state.abortController === controller) state.abortController = undefined;
			state.busy = false;
		}
	};

	pi.registerCommand("btw", {
		description: "Ask a side question: /btw <question>; the answer shows above the editor and never enters the conversation",
		handler: async (args, ctx) => {
			const question = args.trim();
			if (!question) {
				if (state.lastAnswer && ctx.hasUI) {
					showAnswerWidget(ctx, state.lastAnswer);
				} else if (state.lastAnswer) {
					console.error(state.lastAnswer);
				} else {
					report(ctx, "Usage: /btw <question>", "warning");
				}
				return;
			}
			await ask(question, ctx);
		},
	});

	pi.on("input", (event, ctx) => {
		if (event.source === "extension") return { action: "continue" as const };
		if (!/^\/btw(?:\s|$)/u.test(event.text.trimStart())) {
			state.history = [];
			hideWidget(ctx);
		}
		return { action: "continue" as const };
	});

	pi.on("session_start", (_event, ctx) => {
		state.sessionActive = true;
		state.lastAnswer = "";
		state.history = [];
		state.abortController?.abort();
		state.abortController = undefined;
		hideWidget(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		state.sessionActive = false;
		state.abortController?.abort();
		state.abortController = undefined;
		hideWidget(ctx);
	});
}
