/**
 * goal: keep the agent working until a condition holds.
 *
 *   /goal <condition>   set the goal (replaces any active one) and start working on it
 *   /goal               show the status of the goal
 *   /goal-clear         remove the goal
 *
 * Modeled on Claude Code's /goal: https://code.claude.com/docs/en/goal
 *
 * Each time the agent is about to settle, the cheapest available model judges
 * the condition against the transcript and returns a verdict (one fallback
 * attempt runs with the next-cheapest model when the first fails):
 *
 *   not met     the reason goes into the conversation and the agent continues
 *   met         the goal clears
 *   impossible  the goal clears
 *
 * The evaluator cannot run tools; it judges only what the conversation shows.
 * The goal pauses (stays set, stops the loop) after an error, an evaluator
 * failure, or several runs in a row without tool calls. Your next prompt
 * resumes it. Escape stops the loop without a pause: aborted runs never reach
 * agent_before_settle, and the next prompt's run gets evaluated as usual.
 */

import { uuidv7, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import {
	serializeConversation,
	type AgentBeforeSettleEvent,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type SessionEntry,
	type SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "goal";
const STATE_ENTRY_TYPE = "goal-state";
const VERDICT_MESSAGE_TYPE = "goal-verdict";
const MAX_CONDITION_CHARS = 4_000;
const MAX_REASON_CHARS = 500;
const REQUEST_TIMEOUT_MS = 60_000;
// Runs that end with no tool call in a row before the goal pauses: the agent
// is answering the evaluator instead of working.
const MAX_IDLE_RUNS = 3;
const STATUS_REFRESH_MS = 30_000;
const KICKOFF_START_TIMEOUT_MS = 30_000;
// Same budget as session-recap: the head keeps the original goal, the tail
// keeps the current state.
const MAX_CONVERSATION_CHARS = 60_000;
const CONVERSATION_HEAD_CHARS = 4_000;
// One-word conditions that mean "clear" by habit; /goal-clear is the command.
const CLEAR_WORDS = new Set(["clear", "stop", "off", "reset", "none", "cancel"]);

const EVALUATOR_PROMPT = `You judge whether an AI coding agent has met a goal.
You get the goal condition and the conversation so far.
You cannot run commands or read files. Judge only from evidence in the conversation: tool output, command results, file contents the agent showed. A claim without evidence does not count.

Reply with one JSON object and nothing else:
{"verdict": "not_met" | "met" | "impossible", "reason": "<one or two short sentences>"}

- met: the conversation shows that the condition holds now.
- impossible: the condition can never hold, for example it contradicts itself, it needs access the agent cannot get, or a turn or time limit stated in the condition is used up.
- not_met: all other cases. The reason tells the agent what is still missing.`;

type Verdict = "not_met" | "met" | "impossible";

interface Goal {
	condition: string;
	startedAt: number;
	evaluations: number;
	idleRuns: number;
	paused: boolean;
	lastReason?: string;
}

interface Resolved {
	condition: string;
	verdict: Exclude<Verdict, "not_met">;
	durationMs: number;
	evaluations: number;
	reason: string;
}

interface PersistedState {
	version: 1;
	condition: string | null;
}

interface State {
	sessionActive: boolean;
	goal?: Goal;
	lastResolved?: Resolved;
	toolCallsThisRun: number;
	abortController?: AbortController;
	statusTimer?: ReturnType<typeof setInterval>;
	onAgentStart?: () => void;
}

// --- Formatting --------------------------------------------------------------

function formatDuration(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return `${Math.floor(ms / 1000)}s`;
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

// Model output reaches the terminal, so control characters must go.
function sanitize(text: string, maxChars: number): string {
	const flat = text.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ").replace(/\s+/gu, " ").trim();
	const chars = Array.from(flat);
	return chars.length <= maxChars ? flat : `${chars.slice(0, maxChars - 1).join("")}…`;
}

// Print and JSON modes have no UI, and ctx.ui.notify() is a no-op there, so
// pauses and verdicts would vanish. stderr keeps them visible and out of the
// final answer on stdout. Multi-line reports print bare; one-line notices get
// the extension prefix.
function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else console.error(message.includes("\n") ? message : `[goal] ${message}`);
}

// --- Evaluator -----------------------------------------------------------------

// Verdicts are input-heavy (the whole conversation in, one sentence out), so
// input price decides. On a tie, non-Google providers win (user preference),
// then output price decides. Same rules as btw and session-recap.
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

// A single-provider outage must not pause the goal: when the cheapest model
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

function extractText(content: readonly { type: string; text?: string }[]): string {
	return content
		.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n");
}

export function parseVerdict(text: string): { verdict: Verdict; reason: string } | undefined {
	const match = text.match(/\{[\s\S]*\}/u);
	if (!match) return undefined;
	try {
		const parsed = JSON.parse(match[0]) as { verdict?: unknown; reason?: unknown };
		const verdict = typeof parsed.verdict === "string" ? parsed.verdict.toLowerCase().replace(/[\s-]/gu, "_") : "";
		if (verdict !== "not_met" && verdict !== "met" && verdict !== "impossible") return undefined;
		const reason = typeof parsed.reason === "string" ? sanitize(parsed.reason, MAX_REASON_CHARS) : "";
		return { verdict, reason: reason || "(no reason given)" };
	} catch {
		return undefined;
	}
}

type Evaluation = { verdict: Verdict; reason: string } | { error: string };

async function evaluateOnce(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	model: Model<Api>,
	text: string,
	signal: AbortSignal,
): Promise<Evaluation> {
	// Provider retries follow the session's retry settings, like any other pi request.
	const retry = pi.getSettings().retry;
	const maxRetries = retry?.enabled === false ? 0 : retry?.provider?.maxRetries;
	const label = `${model.provider}/${model.id}`;

	let response: AssistantMessage;
	try {
		response = await ctx.modelRegistry
			.streamSimple(
				model,
				{
					systemPrompt: EVALUATOR_PROMPT,
					messages: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }],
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
	} catch (error) {
		return { error: `${error instanceof Error ? error.message : String(error)} (${label})` };
	}

	pi.appendUsage({
		kind: "goal",
		provider: response.provider,
		model: response.model,
		usage: response.usage,
		note: "evaluator",
	});

	// Provider/auth failures resolve with stopReason "error" rather than throwing.
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		return { error: `${response.errorMessage ?? `request ${response.stopReason}`} (${label})` };
	}
	return parseVerdict(extractText(response.content)) ?? { error: `unreadable verdict from ${label}` };
}

// Tries the cheapest model, then the next-cheapest once. A failure covers a
// provider error, a timeout, and an unreadable verdict. Each attempt gets its
// own timeout; a local abort (/goal-clear, session switch) stops both.
async function evaluate(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	goal: Goal,
	event: AgentBeforeSettleEvent,
	abort: AbortSignal,
): Promise<Evaluation> {
	const model = cheapestAvailableModel(ctx);
	if (!model) return { error: "no model available" };
	const fallback = fallbackModel(ctx, model);
	const candidates = fallback ? [model, fallback] : [model];

	const conversation = capConversation(serializeConversation(event.context.llmMessages));
	const text = [
		`## Goal condition\n${goal.condition}`,
		`## Progress\nEvaluations so far: ${goal.evaluations}. Elapsed: ${formatDuration(Date.now() - goal.startedAt)}.`,
		`## Conversation\n${conversation}`,
	].join("\n\n");

	const errors: string[] = [];
	for (const candidate of candidates) {
		if (abort.aborted) break;
		const signal = AbortSignal.any([abort, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
		const result = await evaluateOnce(pi, ctx, candidate, text, signal);
		if (!("error" in result)) return result;
		errors.push(result.error);
	}
	return { error: errors.join("; ") || "aborted" };
}

// --- Persistence ----------------------------------------------------------------

function isStateEntry(entry: SessionEntry): entry is SessionEntry & { data: PersistedState } {
	if (entry.type !== "custom" || entry.customType !== STATE_ENTRY_TYPE) return false;
	const data = (entry as { data?: Partial<PersistedState> }).data;
	return data?.version === 1 && (typeof data.condition === "string" || data.condition === null);
}

function stateDraft(condition: string | null): SessionBoundaryDraft {
	return { type: "custom", customType: STATE_ENTRY_TYPE, data: { version: 1, condition } satisfies PersistedState };
}

function kickoffMessage(condition: string): string {
	return [
		"Work toward this goal until it holds.",
		"After each run, an evaluator checks the condition against this conversation.",
		"It cannot run commands or read files, so show the evidence (command output, test results) in the conversation.",
		"",
		`Goal: ${condition}`,
	].join("\n");
}

// --- Extension -------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	const state: State = { sessionActive: false, toolCallsThisRun: 0 };

	const updateStatus = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) return;
		const goal = state.goal;
		if (!goal) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const elapsed = formatDuration(Date.now() - goal.startedAt);
		ctx.ui.setStatus(STATUS_KEY, goal.paused ? `◎ goal paused ${elapsed}` : `◎ goal ${elapsed}`);
	};

	const stopStatusTimer = (): void => {
		if (state.statusTimer) clearInterval(state.statusTimer);
		state.statusTimer = undefined;
	};

	const startStatusTimer = (ctx: ExtensionContext): void => {
		stopStatusTimer();
		state.statusTimer = setInterval(() => updateStatus(ctx), STATUS_REFRESH_MS);
	};

	const dropGoal = (ctx: ExtensionContext): void => {
		state.abortController?.abort();
		state.abortController = undefined;
		state.goal = undefined;
		stopStatusTimer();
		updateStatus(ctx);
	};

	const pause = (ctx: ExtensionContext, why: string): void => {
		if (!state.goal) return;
		state.goal.paused = true;
		updateStatus(ctx);
		notify(ctx, `goal paused: ${why}. Send a message to resume, or /goal-clear.`, "warning");
	};

	const setGoal = async (condition: string, ctx: ExtensionCommandContext): Promise<void> => {
		state.abortController?.abort();
		state.goal = { condition, startedAt: Date.now(), evaluations: 0, idleRuns: 0, paused: false };
		state.toolCallsThisRun = 0;
		pi.appendEntry<PersistedState>(STATE_ENTRY_TYPE, { version: 1, condition });
		startStatusTimer(ctx);
		updateStatus(ctx);
		const kickoff = kickoffMessage(condition);
		// Print and JSON modes exit when the command returns, so hold the command
		// open until the goal loop settles. The TUI and RPC stay up on their own.
		// waitForIdle() alone returns at once: the kickoff marks the session busy
		// only after its input hooks and auth check, so wait for agent_start first.
		const headless = ctx.mode === "print" || ctx.mode === "json";
		const started = headless
			? new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, KICKOFF_START_TIMEOUT_MS);
					state.onAgentStart = () => {
						clearTimeout(timer);
						resolve();
					};
				})
			: undefined;
		if (ctx.isIdle()) pi.sendUserMessage(kickoff);
		else pi.sendUserMessage(kickoff, { deliverAs: "followUp" });
		if (started) {
			await started;
			state.onAgentStart = undefined;
			await ctx.waitForIdle();
		}
	};

	const describeStatus = (): string => {
		const goal = state.goal;
		if (goal) {
			const lines = [
				`goal${goal.paused ? " (paused)" : ""}: ${goal.condition}`,
				`running ${formatDuration(Date.now() - goal.startedAt)}, ${goal.evaluations} evaluation(s)`,
			];
			if (goal.lastReason) lines.push(`last verdict: ${goal.lastReason}`);
			return lines.join("\n");
		}
		const last = state.lastResolved;
		if (last) {
			return [
				`no goal set. Last goal ${last.verdict === "met" ? "achieved" : "judged impossible"}: ${last.condition}`,
				`took ${formatDuration(last.durationMs)}, ${last.evaluations} evaluation(s). ${last.reason}`,
			].join("\n");
		}
		return "No goal set. Usage: /goal <condition>";
	};

	pi.registerCommand("goal", {
		description: "Keep working until a condition holds: /goal <condition>, /goal (status)",
		handler: async (args, ctx) => {
			const condition = args.trim();
			if (!condition) {
				notify(ctx, describeStatus(), "info");
				return;
			}
			if (CLEAR_WORDS.has(condition.toLowerCase())) {
				notify(ctx, "To remove the goal, use /goal-clear", "warning");
				return;
			}
			if (condition.length > MAX_CONDITION_CHARS) {
				notify(ctx, `Condition is ${condition.length} characters; the limit is ${MAX_CONDITION_CHARS}`, "error");
				return;
			}
			await setGoal(condition, ctx);
		},
	});

	pi.registerCommand("goal-clear", {
		description: "Remove the active goal",
		handler: async (_args, ctx) => {
			const goal = state.goal;
			if (!goal) {
				notify(ctx, "No goal set", "info");
				return;
			}
			dropGoal(ctx);
			pi.appendEntry<PersistedState>(STATE_ENTRY_TYPE, { version: 1, condition: null });
			notify(ctx, `Goal cleared: ${goal.condition}`, "info");
		},
	});

	pi.on("tool_execution_end", () => {
		state.toolCallsThisRun++;
	});

	// A prompt from you resumes a paused goal, like Claude Code's "evaluation
	// resumes after your next prompt".
	pi.on("input", (event, ctx) => {
		if (event.source !== "extension" && state.goal?.paused) {
			state.goal.paused = false;
			state.goal.idleRuns = 0;
			updateStatus(ctx);
		}
		return { action: "continue" as const };
	});

	pi.on("agent_start", () => {
		state.toolCallsThisRun = 0;
		state.onAgentStart?.();
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		const goal = state.goal;
		if (!goal || goal.paused) return;

		if (event.outcome !== "completed") {
			pause(ctx, `the run ended with ${event.outcome}`);
			return;
		}

		const toolCalls = state.toolCallsThisRun;
		state.toolCallsThisRun = 0;

		state.abortController?.abort();
		const controller = new AbortController();
		state.abortController = controller;
		let result: Evaluation;
		try {
			result = await evaluate(pi, ctx, goal, event, controller.signal);
		} catch (error) {
			result = { error: error instanceof Error ? error.message : String(error) };
		} finally {
			if (state.abortController === controller) state.abortController = undefined;
		}

		// /goal-clear, a new goal, or a session switch landed during the request.
		if (!state.sessionActive || state.goal !== goal || controller.signal.aborted) return;

		if ("error" in result) {
			pause(ctx, `evaluator failed: ${result.error}`);
			return;
		}

		goal.evaluations++;
		goal.lastReason = result.reason;

		if (result.verdict === "not_met") {
			goal.idleRuns = toolCalls === 0 ? goal.idleRuns + 1 : 0;
			if (goal.idleRuns >= MAX_IDLE_RUNS) {
				pause(ctx, `${MAX_IDLE_RUNS} runs in a row without a tool call`);
				return;
			}
			updateStatus(ctx);
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: VERDICT_MESSAGE_TYPE,
						content: `Goal not met yet: ${result.reason}\nKeep working toward the goal: ${goal.condition}`,
						display: true,
					},
				],
				continue: true,
			};
		}

		state.lastResolved = {
			condition: goal.condition,
			verdict: result.verdict,
			durationMs: Date.now() - goal.startedAt,
			evaluations: goal.evaluations,
			reason: result.reason,
		};
		dropGoal(ctx);
		const headline = result.verdict === "met" ? "Goal met" : "Goal judged impossible";
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: VERDICT_MESSAGE_TYPE,
					content: `${headline}: ${result.reason}`,
					display: true,
				},
				stateDraft(null),
			],
		};
	});

	// A goal that was active when the session ended comes back on resume, with
	// its counters and timer reset.
	pi.on("session_start", (_event, ctx) => {
		state.sessionActive = true;
		state.lastResolved = undefined;
		dropGoal(ctx);
		const latest = ctx.sessionManager.getBranch().toReversed().find(isStateEntry);
		const condition = latest?.data.condition;
		if (!condition) return;
		state.goal = { condition, startedAt: Date.now(), evaluations: 0, idleRuns: 0, paused: false };
		startStatusTimer(ctx);
		updateStatus(ctx);
		notify(ctx, `goal restored: ${condition}. Send a message to continue, or /goal-clear.`, "info");
	});

	pi.on("session_shutdown", (_event, ctx) => {
		state.sessionActive = false;
		dropGoal(ctx);
	});
}
