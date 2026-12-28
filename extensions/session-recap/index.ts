/**
 * Shows recaps of the session in two forms:
 *
 *   /recap        generate a multi-line markdown recap card in the chat transcript
 *   (idle 5 min)  generate a one-line recap in a widget above the editor, after the
 *                 agent settles and you stay idle
 *   (resume)      show the saved one-line recap when it is current, else regenerate
 *
 * The widget recap clears when you send a message; the card stays in the
 * transcript. Both persist in the session as custom entries (never entering the
 * LLM context), so a resumed session shows them without a model call.
 *
 * Generation uses the cheapest available model with a fresh session ID per
 * request, so recap requests never touch the conversation's continuation
 * state or prompt cache. When that model fails after its provider retries
 * are exhausted, one fallback attempt runs with the next-cheapest model.
 */

import { uuidv7, type Api, type Model } from "@earendil-works/pi-ai";
import {
	buildSessionContext,
	convertToLlm,
	getMarkdownTheme,
	serializeConversation,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	Markdown,
	Text,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type TUI,
} from "@earendil-works/pi-tui";

const WIDGET_KEY = "session-recap";
const ENTRY_TYPE = "session-recap";
const CARD_ENTRY_TYPE = "session-recap-card";
const IDLE_RECAP_DELAY_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
// Escape-stripping below is a port of @tifan/pi-recap's sanitize.ts: model
// output is rendered raw by the terminal, so control sequences must go.
const MAX_RECAP_CHARS = 240;
const MAX_CARD_CHARS = 4_000;
// Recency matters more than completeness for a recap, and write/edit tool
// bodies dominate the size. The head keeps the original goal; the tail keeps
// the current state.
const MAX_CONVERSATION_CHARS = 60_000;
const CONVERSATION_HEAD_CHARS = 4_000;

const ICON = "※ ";
const LABEL = `${ICON}recap: `;
const MIN_RECAP_WIDTH = 12;
const LOADING_FRAMES = ["⡿", "⣟", "⣯", "⣷", "⣾", "⣽", "⣻", "⢿"] as const;
const LOADING_INTERVAL_MS = 70;

const RECAP_SYSTEM_PROMPT = `You write compact recaps for an AI coding-agent session.

Given the current session context, produce one plain-text sentence for the user to resume later.
Start with the user's goal or reason for the session, inferred from user messages. Do not start with the assistant's answer.
Then add the current state and the likely next action, only if they help resume.
Target 140 characters. Never exceed 240 characters.
No label, no prefix, no markdown. Do not mention yourself as "the assistant".

Good: Planning a session-recap extension. Display and triggers decided; next write the widget component.
Bad: I helped plan an extension. The recap will be one line; implementation is next.`;

const CARD_SYSTEM_PROMPT = `You write compact markdown recap cards for an AI coding-agent session.

Given the current session context, write a short markdown recap the user can resume from later.
First line: the user's goal or reason for the session, inferred from user messages. No heading.
Then 2-4 bullets with the current state, key decisions, and important file paths.
Last line: the likely next action, prefixed with "Next:".
Keep it under 80 words. No headings, no code blocks. Do not mention yourself as "the assistant".`;

interface PersistedState {
	version: 1;
	recap: string;
	contextLeafId: string | null;
}

interface CardState {
	version: 1;
	recap: string;
	timestamp: number;
}

interface State {
	sessionActive: boolean;
	runId: number;
	recap: string;
	visible: boolean;
	stale: boolean;
	abortController?: AbortController;
	idleTimer?: ReturnType<typeof setTimeout>;
}

function createState(): State {
	return {
		sessionActive: false,
		runId: 0,
		recap: "",
		visible: false,
		stale: false,
		abortController: undefined,
		idleTimer: undefined,
	};
}

// --- Terminal-output sanitization -------------------------------------------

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

function sanitizeRecapText(text: string, maxChars = MAX_RECAP_CHARS): string {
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
			if (isWhitespaceControl(code)) stripped += " ";
			index++;
			continue;
		}

		stripped += text[index];
		index++;
	}

	return truncatePrintableText(stripped.replace(/\s+/gu, " ").trim(), maxChars);
}

// Card variant: markdown structure (newlines, list markers) must survive, so
// only escape sequences and non-newline control characters are stripped.
function sanitizeCardText(text: string, maxChars = MAX_CARD_CHARS): string {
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

class RecapLine implements Component {
	private readonly theme: Theme;
	private readonly recap: string;

	constructor(theme: Theme, recap: string) {
		this.theme = theme;
		this.recap = recap;
	}

	invalidate(): void {}

	render(width: number): string[] {
		if (width < MIN_RECAP_WIDTH) {
			return [truncateToWidth(this.theme.fg("muted", `${LABEL}${this.recap}`), width)];
		}

		const contentWidth = width - visibleWidth(LABEL);
		const wrapped = wrapTextWithAnsi(this.recap, contentWidth);
		const lines = wrapped.length === 0 ? [""] : wrapped;
		const indent = " ".repeat(visibleWidth(ICON));

		return lines.map((line, index) => {
			const prefix = index === 0 ? `${ICON}${this.theme.bold("recap:")} ` : indent;
			return truncateToWidth(this.theme.fg("muted", `${prefix}${line}`), width);
		});
	}
}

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
		return [truncateToWidth(this.theme.fg("dim", `${LABEL}${frame} generating…`), width)];
	}
}

function showWidget(ctx: ExtensionContext, recap: string): void {
	if (!ctx.hasUI) return;
	const safe = sanitizeRecapText(recap);
	if (!safe) {
		hideWidget(ctx);
		return;
	}
	ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => new RecapLine(theme, safe));
}

function showLoadingWidget(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => new LoadingLine(tui, theme));
}

// Print and JSON modes have no UI and ctx.ui.notify() is a no-op there.
// Multi-line reports print bare; one-line notices get the extension prefix.
function report(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else console.error(message.includes("\n") ? message : `[session-recap] ${message}`);
}

function hideWidget(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setWidget(WIDGET_KEY, undefined);
}

// --- Persistence --------------------------------------------------------------

function isRecapEntry(entry: SessionEntry): boolean {
	return entry.type === "custom" && entry.customType === ENTRY_TYPE;
}

function isCardEntry(entry: SessionEntry): boolean {
	return entry.type === "custom" && entry.customType === CARD_ENTRY_TYPE;
}

function isPersistedState(data: unknown): data is PersistedState {
	if (!data || typeof data !== "object") return false;
	const candidate = data as Partial<PersistedState>;
	return (
		candidate.version === 1 &&
		typeof candidate.recap === "string" &&
		(typeof candidate.contextLeafId === "string" || candidate.contextLeafId === null)
	);
}

function isCardState(data: unknown): data is CardState {
	if (!data || typeof data !== "object") return false;
	const candidate = data as Partial<CardState>;
	return candidate.version === 1 && typeof candidate.recap === "string" && typeof candidate.timestamp === "number";
}

// The recap describes the conversation, not its own entries, so the leaf it
// anchors to must skip both recap entry types.
function currentContextLeafId(ctx: ExtensionContext): string | null {
	const entry = ctx.sessionManager
		.getBranch()
		.toReversed()
		.find((e) => !isRecapEntry(e) && !isCardEntry(e));
	return entry?.id ?? null;
}

// --- Generation ---------------------------------------------------------------

// Recaps fire unattended, so they must not bill the session model's rate when
// a cheaper authenticated model exists. Recap prompts are input-heavy (the
// whole conversation in, one sentence out), so input price decides. On a tie,
// non-Google providers win (user preference), then output price decides.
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

// A single-provider outage must not break recaps: when the cheapest model
// fails, one fallback attempt runs with the next-cheapest model.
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

async function generateRecap(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	state: State,
	options: { manual: boolean; format?: "line" | "card" },
): Promise<void> {
	const format = options.format ?? "line";
	const conversation = buildConversationText(ctx);
	if (!conversation.trim()) {
		if (options.manual) ctx.ui.notify("session-recap: no conversation to recap yet", "info");
		return;
	}

	const model = cheapestAvailableModel(ctx);
	if (!model) {
		if (options.manual) ctx.ui.notify("session-recap: no model available", "warning");
		return;
	}

	if (options.manual) showLoadingWidget(ctx);

	// Provider retries follow the session's retry settings instead of a
	// hardcoded value, so recaps behave like any other pi request.
	const retry = pi.getSettings().retry;
	const maxRetries = retry?.enabled === false ? 0 : retry?.provider?.maxRetries;

	const runId = state.runId;
	state.abortController?.abort();
	const controller = new AbortController();
	state.abortController = controller;

	const fallback = fallbackModel(ctx, model);
	const candidates = fallback ? [model, fallback] : [model];

	const attempt = (m: Model<Api>) => {
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
		return ctx.modelRegistry
			.streamSimple(
				m,
				{
					systemPrompt: format === "card" ? CARD_SYSTEM_PROMPT : RECAP_SYSTEM_PROMPT,
					messages: [
						{
							role: "user",
							content: [{ type: "text", text: `## Current Session Context\n${conversation}` }],
							timestamp: Date.now(),
						},
					],
				},
				{
					reasoning: "low",
					maxTokens: 1024,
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
				// A superseded or aborted run must not report a failure in the new context.
				if (runId !== state.runId || !state.sessionActive || controller.signal.aborted) return;
				failedModel = candidate;
				lastError = error instanceof Error ? error.message : String(error);
				response = undefined;
				continue;
			}

			if (runId !== state.runId || !state.sessionActive || controller.signal.aborted) return;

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
			if (options.manual) {
				hideWidget(ctx);
				report(ctx, `${lastError ?? "request failed"} (${failedModel?.provider}/${failedModel?.id})`, "error");
			}
			return;
		}

		if (format === "card") {
			const card = sanitizeCardText(extractText(response.content));
			hideWidget(ctx);
			if (!card) {
				report(ctx, "model returned an empty recap", "warning");
				return;
			}
			pi.appendEntry<CardState>(CARD_ENTRY_TYPE, {
				version: 1,
				recap: card,
				timestamp: Date.now(),
			});
			// Headless the card never renders; the recap would be lost.
			if (!ctx.hasUI) console.error(card);
			return;
		}

		const recap = sanitizeRecapText(extractText(response.content));
		if (!recap) {
			if (options.manual) {
				hideWidget(ctx);
				report(ctx, "model returned an empty recap", "warning");
			}
			return;
		}

		state.recap = recap;
		state.visible = true;
		state.stale = false;
		pi.appendEntry<PersistedState>(ENTRY_TYPE, {
			version: 1,
			recap,
			contextLeafId: currentContextLeafId(ctx),
		});
		showWidget(ctx, recap);
	} catch (error) {
		// A superseded or aborted run must not report a failure in the new context.
		if (runId !== state.runId || !state.sessionActive || controller.signal.aborted) return;
		if (options.manual) {
			hideWidget(ctx);
			const message = error instanceof Error ? error.message : String(error);
			report(ctx, message, "error");
		}
		// Automatic recaps are best-effort: keep the previous recap on transient failures.
	} finally {
		if (state.abortController === controller) state.abortController = undefined;
	}
}

function restoreRecap(pi: ExtensionAPI, ctx: ExtensionContext, state: State): void {
	// Without a UI the widget never shows, so a regenerated recap is a wasted model call.
	if (!ctx.hasUI) return;
	const branch = ctx.sessionManager.getBranch();
	const reversed = branch.toReversed();
	const latest = reversed.find((e) => isRecapEntry(e) && isPersistedState((e as { data?: unknown }).data));
	// A recap restores only when nothing but recap entries came after it.
	const lastContent = reversed.find((e) => !isRecapEntry(e) && !isCardEntry(e));

	if (latest && lastContent && branch.indexOf(latest) > branch.indexOf(lastContent)) {
		const data = (latest as { data: PersistedState }).data;
		if (data.contextLeafId === currentContextLeafId(ctx)) {
			state.recap = data.recap;
			state.visible = true;
			showWidget(ctx, data.recap);
			return;
		}
	}

	void generateRecap(pi, ctx, state, { manual: false }).catch(() => {});
}

function scheduleIdleRecap(pi: ExtensionAPI, ctx: ExtensionContext, state: State): void {
	if (state.idleTimer) clearTimeout(state.idleTimer);
	state.idleTimer = setTimeout(() => {
		state.idleTimer = undefined;
		if (!state.sessionActive || !state.stale || !ctx.isIdle()) return;
		state.stale = false;
		void generateRecap(pi, ctx, state, { manual: false }).catch(() => {});
	}, IDLE_RECAP_DELAY_MS);
}

function clearIdleTimer(state: State): void {
	if (!state.idleTimer) return;
	clearTimeout(state.idleTimer);
	state.idleTimer = undefined;
}

// --- Extension -----------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	const state = createState();

	pi.registerEntryRenderer<CardState>(CARD_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(theme.fg("accent", `${ICON}recap`)));
		if (isCardState(entry.data)) {
			box.addChild(
				new Markdown(entry.data.recap, 0, 0, getMarkdownTheme(), {
					color: (text) => theme.fg("muted", text),
				}),
			);
			if (expanded) {
				box.addChild(new Text(theme.fg("dim", new Date(entry.data.timestamp).toLocaleString())));
			}
		}
		return box;
	});

	pi.registerCommand("recap", {
		description: "Generate a markdown recap card in the transcript",
		handler: async (_args, ctx) => {
			clearIdleTimer(state);
			await generateRecap(pi, ctx, state, { manual: true, format: "card" });
		},
	});

	pi.on("session_start", (_event, ctx) => {
		state.sessionActive = true;
		state.runId++;
		state.recap = "";
		state.visible = false;
		state.stale = false;
		clearIdleTimer(state);
		state.abortController?.abort();
		state.abortController = undefined;
		hideWidget(ctx);
		restoreRecap(pi, ctx, state);
	});

	pi.on("input", (event, ctx) => {
		if (event.source === "extension") return { action: "continue" as const };
		clearIdleTimer(state);
		if (!/^\/recap(?:\s|$)/u.test(event.text.trimStart())) {
			state.visible = false;
			hideWidget(ctx);
		}
		return { action: "continue" as const };
	});

	pi.on("before_agent_start", (_event, ctx) => {
		state.runId++;
		state.stale = false;
		state.visible = false;
		clearIdleTimer(state);
		state.abortController?.abort();
		state.abortController = undefined;
		hideWidget(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (!state.sessionActive) return;
		state.stale = true;
		scheduleIdleRecap(pi, ctx, state);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		state.sessionActive = false;
		state.runId++;
		clearIdleTimer(state);
		state.abortController?.abort();
		state.abortController = undefined;
		hideWidget(ctx);
	});
}
