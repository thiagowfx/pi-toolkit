/**
 * Loop Guard Extension
 *
 * Detects an agent that loops without progress, and pushes it to change strategy.
 *
 * - Tool cycles: a trailing periodic suffix of period k = 1..8 over call signatures
 *   (A A A, A B A B, A B C A B C). The signature is a hash of the tool name and the
 *   canonical arguments (key order and whitespace do not matter).
 * - Read thrash: the same read-only call, or the same file lines, read again and again
 *   with no mutating tool call in between.
 * - Error stagnation: the same tool fails with the same normalized error, even when the
 *   arguments change a little or read-only calls come in between.
 * - Chant loops: a 50-char window of assistant prose or thinking that repeats 10+ times
 *   at a short, periodic distance. Code fences, lists, tables, and headings reset it.
 *   The next LLM call gets a warning message appended.
 *
 * Four tiers, by repeat count (balanced preset 3/4/6/8):
 * - warning, elevated: a loop analysis report is appended to the tool result.
 * - critical: the report, plus a UI notification.
 * - blocked: the call is blocked. With a UI, a dialog can allow one more attempt.
 *
 * Commands:
 * - /loop-guard: show the preset and the recent tool-call window.
 * - /loop-guard-preset <balanced|strict|relaxed|off>: set the sensitivity. The choice is
 *   stored in the session and comes back on resume. Without an argument, a dialog asks.
 *
 * Forked from the Loop & Chant Guard module of chenglong-liu/pi-toolkit (MIT, see LICENSE
 * in this directory). Dropped: the /toolkit command, module toggles, the usage tracker,
 * the on-disk config and event log, the special history for the ctx_reduce tool, and the
 * other toolkit modules. The detection logic and thresholds stay the same.
 */

import { createHash } from "node:crypto";
import { posix, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

// --- Detector --------------------------------------------------------------------

type LoopSeverity = "none" | "warning" | "elevated" | "critical" | "blocked";
type LoopKind = "single" | "cycle" | "stagnation" | "read_thrash";

const CONTENT_CHUNK_SIZE = 50;
const CONTENT_LOOP_THRESHOLD = 10;
const MAX_CONTENT_HISTORY_CHARS = 20000;

interface LoopThresholds {
	warning: number;
	elevated: number;
	critical: number;
	blocked: number;
	maxCyclePeriod: number;
}

type Preset = "balanced" | "strict" | "relaxed" | "off";
const PRESETS: readonly Preset[] = ["balanced", "strict", "relaxed", "off"];

const PRESET_THRESHOLDS: Record<Exclude<Preset, "off">, LoopThresholds> = {
	balanced: { warning: 3, elevated: 4, critical: 6, blocked: 8, maxCyclePeriod: 8 },
	strict: { warning: 2, elevated: 3, critical: 4, blocked: 5, maxCyclePeriod: 8 },
	relaxed: { warning: 4, elevated: 6, critical: 8, blocked: 12, maxCyclePeriod: 8 },
};

interface RecordedToolCall {
	toolCallId?: string;
	toolName: string;
	signature: string;
	argsPreview: string;
	resultPreview?: string;
	errorFingerprint?: string;
	isError?: boolean;
}

interface LoopCheckResult {
	severity: LoopSeverity;
	kind: LoopKind;
	repeatCount: number;
	period: number;
	cycleTools: string[];
	toolName: string;
	guidance?: string;
}

interface ContentLoopCheckResult {
	isChantLoop: boolean;
	repeatedPreview?: string;
	occurrences?: number;
}

type CanonicalJson = string | number | boolean | null | undefined | CanonicalJson[] | { [key: string]: CanonicalJson };

function canonicalizeValue(value: unknown): CanonicalJson {
	if (value === null || value === undefined) return value;
	if (typeof value === "string") return value.trim().replace(/\s+/g, " ");
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (Array.isArray(value)) return value.map(canonicalizeValue);
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		const sorted: { [key: string]: CanonicalJson } = {};
		for (const key of Object.keys(record).sort()) {
			if (record[key] !== undefined) sorted[key] = canonicalizeValue(record[key]);
		}
		return sorted;
	}
	return String(value);
}

function computeCallSignature(toolName: string, args: unknown): string {
	const canonical = JSON.stringify({ tool: toolName, args: canonicalizeValue(args ?? {}) });
	return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function truncate(text: string, maxChars: number): string {
	return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function formatArgsPreview(args: unknown, maxChars = 68): string {
	if (args === null || args === undefined) return "-";
	if (typeof args === "string") return truncate(args.trim().replace(/\s+/g, " "), maxChars) || "-";
	if (typeof args === "object" && !Array.isArray(args)) {
		const rec = args as Record<string, unknown>;
		const primaryKeys = ["command", "path", "file", "query", "pattern", "symbol", "url", "action", "subject", "task"];
		const parts: string[] = [];
		for (const k of primaryKeys) {
			const val = rec[k];
			if (typeof val === "string" && val.trim().length > 0) parts.push(val.trim().replace(/\s+/g, " "));
		}
		if (parts.length > 0) return truncate(parts.join(" · "), maxChars);
		const kv = Object.entries(rec)
			.filter(([, v]) => v !== undefined && v !== null)
			.slice(0, 3)
			.map(([k, v]) => `${k}=${typeof v === "string" ? v.trim().replace(/\s+/g, " ") : JSON.stringify(v)}`)
			.join(" ");
		return kv ? truncate(kv, maxChars) : "-";
	}
	try {
		return truncate(JSON.stringify(canonicalizeValue(args)), maxChars);
	} catch {
		return "-";
	}
}

function computeErrorFingerprint(toolName: string, output: string): string {
	const trimmed = output.trim();
	const bounded = trimmed.length <= 500 ? trimmed : `${trimmed.slice(0, 250)}\n...\n${trimmed.slice(-250)}`;
	const normalized = bounded
		.replace(/\b0x[0-9a-fA-F]+\b/g, "<hex>")
		.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
		.replace(/:\d+:\d+/g, ":<line>:<col>")
		.replace(/\bpid[=:\s]+\d+/gi, "pid=<n>")
		.replace(/\s+/g, " ");
	return createHash("sha256").update(`${toolName}:${normalized}`).digest("hex").slice(0, 16);
}

interface PeriodicCycleMatch {
	period: number;
	repeatCount: number;
	cycleTools: string[];
}

/** Longest trailing run of a repeated block of length 1..maxPeriod. */
function detectPeriodicSuffix(history: readonly RecordedToolCall[], maxPeriod: number): PeriodicCycleMatch {
	const n = history.length;
	if (n === 0) return { period: 1, repeatCount: 0, cycleTools: [] };

	let best: PeriodicCycleMatch = { period: 1, repeatCount: 1, cycleTools: [history[n - 1]!.toolName] };
	const upperPeriod = Math.min(maxPeriod, Math.floor(n / 2));
	for (let k = 1; k <= upperPeriod; k++) {
		let repeats = 1;
		while (n - (repeats + 1) * k >= 0) {
			let matches = true;
			for (let offset = 0; offset < k; offset++) {
				if (history[n - k + offset]!.signature !== history[n - (repeats + 1) * k + offset]!.signature) {
					matches = false;
					break;
				}
			}
			if (!matches) break;
			repeats++;
		}
		if (repeats > best.repeatCount) {
			const cycleSlice = history.slice(n - k);
			// A A A A is a period-1 loop, not a period-2 one.
			const allSameInSlice = k > 1 && cycleSlice.every((item) => item.signature === cycleSlice[0]!.signature);
			if (!allSameInSlice) {
				best = { period: k, repeatCount: repeats, cycleTools: cycleSlice.map((item) => item.toolName) };
			}
		}
	}
	return best;
}

const PURE_READONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

// Calls that do not change the workspace: they neither reset the read-thrash window nor
// break an error-stagnation streak.
const NON_MUTATING_INTERLEAVED_TOOLS = new Set([...PURE_READONLY_TOOLS, "todo", "ask_user_question"]);

const MAX_STAGNATION_INTERLEAVED_GAPS = 3;

function normalizeReadTargetPath(args: unknown, cwd?: string): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const rec = args as Record<string, unknown>;
	for (const key of ["path", "filePath", "file"]) {
		const val = rec[key];
		if (typeof val === "string" && val.trim().length > 0) {
			const trimmed = val.trim().replace(/\\/g, "/");
			if (typeof cwd === "string" && cwd.trim().length > 0) return resolve(cwd.trim(), trimmed).replace(/\\/g, "/");
			return posix.normalize(trimmed);
		}
	}
	return undefined;
}

/** Streak length (including the pending call) of identical errors from `pendingToolName`. */
function detectErrorStagnation(history: readonly RecordedToolCall[], pendingToolName: string): number {
	let streak = 0;
	let targetFingerprint: string | undefined;
	let interleavedGap = 0;

	for (let i = history.length - 1; i >= 0; i--) {
		const item = history[i]!;
		if (item.toolName !== pendingToolName) {
			if (NON_MUTATING_INTERLEAVED_TOOLS.has(item.toolName) && interleavedGap < MAX_STAGNATION_INTERLEAVED_GAPS) {
				interleavedGap++;
				continue;
			}
			break;
		}
		if (!item.isError || !item.errorFingerprint) break;
		if (!targetFingerprint) {
			targetFingerprint = item.errorFingerprint;
			streak = 1;
			interleavedGap = 0;
		} else if (item.errorFingerprint === targetFingerprint) {
			streak++;
			interleavedGap = 0;
		} else {
			break;
		}
	}
	return streak > 0 ? streak + 1 : 0;
}

function classifyLoopSeverity(repeatCount: number, thresholds: LoopThresholds): LoopSeverity {
	if (repeatCount >= thresholds.blocked) return "blocked";
	if (repeatCount >= thresholds.critical) return "critical";
	if (repeatCount >= thresholds.elevated) return "elevated";
	if (repeatCount >= thresholds.warning) return "warning";
	return "none";
}

function padRight(text: string, width: number): string {
	return text.length >= width ? text.slice(0, width) : text + " ".repeat(width - text.length);
}

function buildLoopAnalysisReport(check: LoopCheckResult, recentCalls: readonly RecordedToolCall[]): string {
	const { kind, repeatCount, period, cycleTools, severity } = check;
	const patternDesc =
		kind === "cycle" && period > 1
			? `Cycle (${cycleTools.join(" → ")}) × ${repeatCount}`
			: kind === "stagnation"
				? `${cycleTools[0] ?? "tool"} same-error streak × ${repeatCount}`
				: kind === "read_thrash"
					? `${cycleTools[0] ?? "read"} redundant read × ${repeatCount}`
					: `${cycleTools[0] ?? "tool"} identical call × ${repeatCount}`;

	if (severity === "warning") {
		if (kind === "read_thrash") {
			return `[loop-guard · WARN ${repeatCount}x] ${patternDesc} — target lines or query were already read without any workspace mutation; stop re-reading and proceed with edits or a new strategy.`;
		}
		return `[loop-guard · WARN ${repeatCount}x] ${patternDesc} — repeating identical inputs will not change the result; adjust parameters or strategy.`;
	}

	const completed = recentCalls.filter((c) => c.resultPreview !== undefined).slice(-5);
	const allSameResult = completed.length > 1 && new Set(completed.map((c) => c.resultPreview)).size === 1;
	const allErrors = completed.length > 0 && completed.every((c) => c.isError);

	const diagnosis =
		kind === "read_thrash"
			? "Target lines or read-only query were already read multiple times with zero workspace changes in between."
			: allSameResult
				? "Identical output on every call; repeating will produce no change."
				: allErrors
					? "Every attempt failed with the same error; current arguments cannot succeed."
					: "Execution is cycling without forward progress.";

	const action =
		severity === "elevated"
			? "Switch tools/parameters or delegate to a subagent."
			: severity === "critical"
				? "Stop repeating this call; explain the blocker and ask the user."
				: "Circuit breaker tripped — call blocked. Ask the user how to proceed.";

	const rule = "─".repeat(86);
	const lines = [`## Loop Analysis  [${severity.toUpperCase()} · ${patternDesc}]`, rule, `DIAGNOSIS  ${diagnosis}`, `ACTION     ${action}`];
	if (completed.length > 0) {
		lines.push(rule, `${padRight("#", 4)}${padRight("STATE", 7)}${padRight("TOOL", 14)}${padRight("TARGET", 28)}OUTPUT`, rule);
		completed.forEach((c, i) => {
			const out = (c.resultPreview ?? "").trim().replace(/\s+/g, " ").slice(0, 32);
			lines.push(
				`${padRight(String(i + 1).padStart(2, "0"), 4)}${padRight(c.isError ? "ERR" : "OK", 7)}${padRight(c.toolName, 14)}${padRight(formatArgsPreview(c.argsPreview, 26), 28)}${out}`,
			);
		});
		lines.push(rule);
	}
	return lines.join("\n");
}

function formatStatus(preset: Preset, thresholds: LoopThresholds, history: readonly RecordedToolCall[]): string {
	const rule = "─".repeat(82);
	const header =
		preset === "off"
			? "loop-guard · OFF"
			: `loop-guard · ${preset.toUpperCase()}   [warn:${thresholds.warning}x  elevated:${thresholds.elevated}x  critical:${thresholds.critical}x  block:${thresholds.blocked}x  period:≤${thresholds.maxCyclePeriod}]`;

	const collapsed: Array<{ toolName: string; argsPreview: string; isError: boolean; count: number }> = [];
	for (const item of history) {
		const prev = collapsed[collapsed.length - 1];
		if (prev && prev.toolName === item.toolName && prev.argsPreview === item.argsPreview && prev.isError === Boolean(item.isError)) {
			prev.count++;
		} else {
			collapsed.push({ toolName: item.toolName, argsPreview: item.argsPreview, isError: Boolean(item.isError), count: 1 });
		}
	}

	const lines = [header, rule, `${padRight("#", 4)}${padRight("STATE", 7)}${padRight("COUNT", 7)}${padRight("TOOL", 16)}TARGET`, rule];
	const rows = collapsed.slice(-8);
	if (rows.length === 0) lines.push("    (no tool calls recorded in current window)");
	rows.forEach((r, i) => {
		lines.push(`${padRight(String(i + 1).padStart(2, "0"), 4)}${padRight(r.isError ? "ERR" : "OK", 7)}${padRight(`${r.count}x`, 7)}${padRight(r.toolName, 16)}${r.argsPreview}`);
	});
	lines.push(rule, "Change the sensitivity with /loop-guard-preset <balanced|strict|relaxed|off>.");
	return lines.join("\n");
}

class ToolCallLoopDetector {
	private history: RecordedToolCall[] = [];
	private readonly maxHistory = 128;
	private readonlySigCounts = new Map<string, number>();
	private fileLineHits = new Map<string, Map<number, number>>();
	thresholds: LoopThresholds = { ...PRESET_THRESHOLDS.balanced };
	enabled = true;

	getHistory(): readonly RecordedToolCall[] {
		return this.history;
	}

	resetReadOnlyWindow(): void {
		this.readonlySigCounts.clear();
		this.fileLineHits.clear();
	}

	reset(): void {
		this.history = [];
		this.resetReadOnlyWindow();
	}

	checkAndRecordCall(toolName: string, args: unknown, toolCallId: string, cwd: string): LoopCheckResult {
		const signature = computeCallSignature(toolName, args);
		const pendingCall: RecordedToolCall = { toolCallId, toolName, signature, argsPreview: formatArgsPreview(args) };

		if (!NON_MUTATING_INTERLEAVED_TOOLS.has(toolName)) this.resetReadOnlyWindow();

		let readThrashCount = 0;
		if (PURE_READONLY_TOOLS.has(toolName)) {
			const sigRepeats = (this.readonlySigCounts.get(signature) ?? 0) + 1;
			this.readonlySigCounts.set(signature, sigRepeats);

			// Median hit count over the read lines, so a shifted offset window still counts.
			let medianLineHits = 1;
			const normPath = toolName === "read" ? normalizeReadTargetPath(args, cwd) : undefined;
			if (normPath) {
				const rec = args as Record<string, unknown>;
				const rawOffset = typeof rec.offset === "number" && Number.isFinite(rec.offset) ? Math.floor(rec.offset) : 1;
				const rawLimit = typeof rec.limit === "number" && Number.isFinite(rec.limit) ? Math.floor(rec.limit) : 2000;
				const offset = Math.max(1, rawOffset);
				const limit = Math.min(2000, Math.max(1, rawLimit));

				let lineMap = this.fileLineHits.get(normPath);
				if (!lineMap) {
					lineMap = new Map<number, number>();
					this.fileLineHits.set(normPath, lineMap);
				}
				const counts: number[] = [];
				for (let ln = offset; ln < offset + limit; ln++) {
					const nextHits = (lineMap.get(ln) ?? 0) + 1;
					lineMap.set(ln, nextHits);
					counts.push(nextHits);
				}
				counts.sort((a, b) => a - b);
				medianLineHits = counts[Math.floor(counts.length / 2)] ?? 1;
			}
			readThrashCount = Math.max(sigRepeats, medianLineHits);
		}

		const cycleMatch = detectPeriodicSuffix([...this.history, pendingCall], this.thresholds.maxCyclePeriod);
		const errorStagnationCount = detectErrorStagnation(this.history, toolName);

		let kind: LoopKind = cycleMatch.period > 1 ? "cycle" : "single";
		let repeatCount = cycleMatch.repeatCount;
		let period = cycleMatch.period;
		let cycleTools = cycleMatch.cycleTools;
		if (errorStagnationCount > repeatCount) {
			kind = "stagnation";
			repeatCount = errorStagnationCount;
			period = 1;
			cycleTools = [toolName];
		}
		if (readThrashCount > repeatCount) {
			kind = "read_thrash";
			repeatCount = readThrashCount;
			period = 1;
			cycleTools = [toolName];
		}

		this.history.push(pendingCall);
		if (this.history.length > this.maxHistory) this.history.shift();

		const result: LoopCheckResult = { severity: classifyLoopSeverity(repeatCount, this.thresholds), kind, repeatCount, period, cycleTools, toolName };
		if (result.severity !== "none") result.guidance = buildLoopAnalysisReport(result, this.history);
		return result;
	}

	recordResult(output: string, isError: boolean, toolCallId: string): void {
		const target = this.history.findLast((c) => c.toolCallId === toolCallId);
		if (!target) return;
		target.resultPreview = output.slice(0, 300);
		target.isError = isError;
		if (isError) target.errorFingerprint = computeErrorFingerprint(target.toolName, output);
	}
}

// --- Chant loops -----------------------------------------------------------------

const STRUCTURAL_MARKDOWN_LINE_RE = /^(?:#{1,6}(?:\s+|$)|>\s*|(?:---+|\*\*\*+|___+)\s*$|[-*+]\s+|\d+[.)]\s+|\|.*\|)/;

function isStructuralMarkdownLine(trimmedLine: string): boolean {
	if (!trimmedLine) return false;
	return STRUCTURAL_MARKDOWN_LINE_RE.test(trimmedLine) || /\|.*\|/.test(trimmedLine);
}

function isLoopDetectedForChunk(existingIndices: readonly number[], history: string): boolean {
	if (existingIndices.length < CONTENT_LOOP_THRESHOLD) return false;

	const recentIndices = existingIndices.slice(-CONTENT_LOOP_THRESHOLD);
	const averageDistance = (recentIndices[recentIndices.length - 1]! - recentIndices[0]!) / (CONTENT_LOOP_THRESHOLD - 1);
	if (averageDistance > CONTENT_CHUNK_SIZE * 5) return false;

	// A real chant repeats the same text between hits; varied text between hits is prose
	// that happens to share a phrase.
	const periods = new Set<string>();
	for (let i = 0; i < recentIndices.length - 1; i++) {
		periods.add(history.slice(recentIndices[i]!, recentIndices[i + 1]!));
	}
	return periods.size <= Math.floor(CONTENT_LOOP_THRESHOLD / 2);
}

/** Port of the gemini-cli LoopDetectionService content check. */
function checkContentLoop(text: string): ContentLoopCheckResult {
	if (!text || text.length < CONTENT_CHUNK_SIZE * 2) return { isChantLoop: false };

	let history = "";
	let lastIndex = 0;
	let inCodeBlock = false;
	const contentStats = new Map<string, number[]>();

	const resetTracking = () => {
		history = "";
		lastIndex = 0;
		contentStats.clear();
	};

	const truncateHistoryIfNeeded = () => {
		if (history.length <= MAX_CONTENT_HISTORY_CHARS) return;
		const truncateLength = history.length - MAX_CONTENT_HISTORY_CHARS;
		history = history.slice(truncateLength);
		lastIndex = Math.max(0, lastIndex - truncateLength);
		for (const [hash, oldIndices] of contentStats.entries()) {
			const adjusted = oldIndices.map((idx) => idx - truncateLength).filter((idx) => idx >= 0);
			if (adjusted.length > 0) contentStats.set(hash, adjusted);
			else contentStats.delete(hash);
		}
	};

	for (const line of text.split(/\r?\n/)) {
		const fenceMatches = line.match(/```/g);
		if (fenceMatches) {
			resetTracking();
			if (fenceMatches.length % 2 === 1) inCodeBlock = !inCodeBlock;
			continue;
		}
		if (inCodeBlock) continue;

		const trimmed = line.trim();
		if (isStructuralMarkdownLine(trimmed)) {
			resetTracking();
			continue;
		}
		if (trimmed.length === 0) {
			if (history.length > 0) history += "\n";
			continue;
		}

		history += history.length > 0 ? `\n${line}` : line;
		truncateHistoryIfNeeded();

		while (lastIndex + CONTENT_CHUNK_SIZE <= history.length) {
			const currentIndex = lastIndex;
			const chunk = history.slice(currentIndex, currentIndex + CONTENT_CHUNK_SIZE);
			lastIndex += 1;

			const chunkHash = createHash("sha256").update(chunk).digest("hex").slice(0, 16);
			const existingIndices = contentStats.get(chunkHash) ?? [];
			existingIndices.push(currentIndex);
			contentStats.set(chunkHash, existingIndices);

			if (isLoopDetectedForChunk(existingIndices, history)) {
				return { isChantLoop: true, repeatedPreview: chunk.trim().replace(/\s+/g, " "), occurrences: existingIndices.length };
			}
		}
	}
	return { isChantLoop: false };
}

interface AssistantMessageCandidate {
	role?: unknown;
	responseId?: unknown;
	timestamp?: unknown;
	content?: unknown;
}

/** Text blocks and thinking blocks, checked separately. */
function extractAssistantProseSegments(message: unknown): string[] {
	if (!message || typeof message !== "object") return [];
	const msg = message as AssistantMessageCandidate;
	if (msg.role !== "assistant") return [];
	if (typeof msg.content === "string") return msg.content.trim().length > 0 ? [msg.content] : [];
	if (!Array.isArray(msg.content)) return [];

	const textParts: string[] = [];
	const thinkingParts: string[] = [];
	for (const item of msg.content) {
		if (!item || typeof item !== "object") continue;
		const block = item as Record<string, unknown>;
		if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) textParts.push(block.text);
		else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) thinkingParts.push(block.thinking);
	}
	const segments: string[] = [];
	if (textParts.length > 0) segments.push(textParts.join("\n"));
	if (thinkingParts.length > 0) segments.push(thinkingParts.join("\n"));
	return segments;
}

interface PendingChantWarning {
	triggerMessage: AssistantMessageCandidate;
	responseId?: string;
	timestamp?: number;
	proseSignature: string;
	text: string;
}

function findLastAssistantMessage(messages: readonly unknown[]): AssistantMessageCandidate | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const item = messages[i];
		if (item && typeof item === "object" && (item as AssistantMessageCandidate).role === "assistant") return item as AssistantMessageCandidate;
	}
	return undefined;
}

/** The warning applies only while the looping message is still the last assistant message (not after a branch rewind). */
function matchesPendingChantTrigger(candidate: AssistantMessageCandidate | undefined, pending: PendingChantWarning): boolean {
	if (!candidate) return false;
	if (candidate === pending.triggerMessage) return true;
	if (pending.responseId !== undefined) return candidate.responseId === pending.responseId;
	if (pending.timestamp !== undefined) return candidate.timestamp === pending.timestamp;
	return extractAssistantProseSegments(candidate).join("\n") === pending.proseSignature;
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((item): item is { type: "text"; text: string } => item?.type === "text" && typeof item.text === "string")
		.map((item) => item.text)
		.join("\n");
}

// --- Extension -------------------------------------------------------------------

const PRESET_ENTRY_TYPE = "loop-guard-preset";

function isPresetEntry(entry: SessionEntry): entry is SessionEntry & { data: { preset: Preset } } {
	if (entry.type !== "custom" || entry.customType !== PRESET_ENTRY_TYPE) return false;
	const preset = (entry as { data?: { preset?: unknown } }).data?.preset;
	return typeof preset === "string" && (PRESETS as readonly string[]).includes(preset);
}

export default function (pi: ExtensionAPI) {
	const detector = new ToolCallLoopDetector();
	const pendingChecks = new Map<string, LoopCheckResult>();
	let preset: Preset = "balanced";
	let pendingChantWarning: PendingChantWarning | null = null;
	let inspectedMessages = new WeakSet<object>();

	const notify = (ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "warning") => {
		if (ctx.hasUI) ctx.ui.notify(message, type);
	};

	const applyPreset = (next: Preset) => {
		preset = next;
		detector.enabled = next !== "off";
		if (next !== "off") detector.thresholds = { ...PRESET_THRESHOLDS[next] };
		detector.reset();
		pendingChecks.clear();
		pendingChantWarning = null;
	};

	const resetState = () => {
		detector.reset();
		pendingChecks.clear();
		pendingChantWarning = null;
		inspectedMessages = new WeakSet<object>();
	};

	// turn_end and agent_end both carry the message; the WeakSet keeps it to one check.
	const inspectAssistantMessage = (message: unknown, ctx: ExtensionContext): void => {
		if (!detector.enabled || !message || typeof message !== "object") return;
		if (inspectedMessages.has(message)) return;
		inspectedMessages.add(message);

		const segments = extractAssistantProseSegments(message);
		for (const segment of segments) {
			const check = checkContentLoop(segment);
			if (!check.isChantLoop) continue;
			const occurrences = check.occurrences ?? CONTENT_LOOP_THRESHOLD;
			const preview = check.repeatedPreview ?? "repetitive prose/thinking block";
			notify(ctx, `loop-guard: repetitive text generation loop (${occurrences}x): "${preview.slice(0, 60)}"`);
			const msg = message as AssistantMessageCandidate;
			pendingChantWarning = {
				triggerMessage: msg,
				proseSignature: segments.join("\n"),
				// The repeated text stays out of the warning, so the model does not read it again.
				text: `[loop-guard · SYSTEM WARNING] Previous assistant turn entered a repetitive text generation loop (${occurrences}x repeated chunk). Do NOT repeat text or thinking blocks; summarize concisely and change strategy.`,
				...(typeof msg.responseId === "string" && msg.responseId.length > 0 ? { responseId: msg.responseId } : {}),
				...(typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) ? { timestamp: msg.timestamp } : {}),
			};
			break;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		const latest = ctx.sessionManager.getBranch().toReversed().find(isPresetEntry);
		applyPreset(latest?.data.preset ?? "balanced");
		resetState();
	});

	pi.on("session_tree", (event) => {
		if (event.oldLeafId === event.newLeafId) return;
		resetState();
	});

	pi.on("session_shutdown", () => {
		resetState();
	});

	pi.on("agent_start", () => {
		if (!detector.enabled) return;
		detector.resetReadOnlyWindow();
		inspectedMessages = new WeakSet<object>();
	});

	pi.on("turn_end", (event, ctx) => {
		inspectAssistantMessage(event.message, ctx);
	});

	pi.on("agent_end", (event, ctx) => {
		for (const msg of event.messages) inspectAssistantMessage(msg, ctx);
	});

	pi.on("context", (event) => {
		if (!detector.enabled || !pendingChantWarning) return undefined;
		const pending = pendingChantWarning;
		pendingChantWarning = null;
		if (!matchesPendingChantTrigger(findLastAssistantMessage(event.messages), pending)) return undefined;
		return {
			messages: [...event.messages, { role: "user", content: [{ type: "text", text: pending.text }], timestamp: Date.now() }],
		};
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!detector.enabled) return undefined;

		const check = detector.checkAndRecordCall(event.toolName, event.input, event.toolCallId, ctx.cwd);
		pendingChecks.set(event.toolCallId, check);

		// A stagnation streak only counts once the pending call fails too, so tool_result reports it.
		const deferStagnation = check.kind === "stagnation" && check.severity !== "blocked";
		if (check.severity === "critical" && !deferStagnation) {
			notify(ctx, `loop-guard: critical loop (${check.repeatCount}x): ${check.cycleTools.join(" → ")}`);
		}
		if (check.severity !== "blocked") return undefined;

		const cycleDesc = check.cycleTools.join(" → ");
		pendingChecks.delete(event.toolCallId);
		if (ctx.hasUI) {
			const optStop = "Block call & force agent to rethink (Recommended)";
			const optAllowOnce = "Allow one more attempt (reset counter)";
			const choice = await ctx.ui.select(`Loop detected (${check.repeatCount}x): ${cycleDesc}`, [optStop, optAllowOnce]);
			detector.reset();
			if (choice === optAllowOnce) return undefined;
		} else {
			detector.reset();
		}
		return {
			block: true,
			reason:
				check.guidance ??
				`Loop circuit breaker tripped after ${check.repeatCount} identical ${cycleDesc} cycles. Stop repeating this sequence and ask the user how to proceed.`,
		};
	});

	pi.on("tool_result", (event, ctx) => {
		const check = pendingChecks.get(event.toolCallId);
		pendingChecks.delete(event.toolCallId);
		if (!detector.enabled) return undefined;

		detector.recordResult(extractTextFromContent(event.content), Boolean(event.isError), event.toolCallId);

		if (!check || check.severity === "none" || check.severity === "blocked") return undefined;
		if (check.kind === "stagnation") {
			if (!event.isError) return undefined;
			if (check.severity === "critical") notify(ctx, `loop-guard: critical loop (${check.repeatCount}x): ${check.cycleTools.join(" → ")}`);
		}
		const report = buildLoopAnalysisReport(check, detector.getHistory());
		return { content: [...event.content, { type: "text", text: `\n\n${report}` }] };
	});

	const report = (ctx: ExtensionContext, text: string) => {
		if (ctx.hasUI) ctx.ui.notify(text, "info");
		else process.stderr.write(`${text}\n`);
	};

	pi.registerCommand("loop-guard", {
		description: "Show the loop-guard preset and the recent tool-call window",
		handler: async (_args, ctx) => {
			report(ctx, formatStatus(preset, detector.thresholds, detector.getHistory()));
		},
	});

	pi.registerCommand("loop-guard-preset", {
		description: "Set the loop-guard sensitivity: balanced (3/4/6/8x), strict (2/3/4/5x), relaxed (4/6/8/12x), or off",
		getArgumentCompletions: (prefix) => {
			const items = PRESETS.filter((p) => p.startsWith(prefix.trim())).map((p) => ({ value: p, label: p }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			let next = args.trim().toLowerCase();
			if (!next && ctx.hasUI) {
				const choice = await ctx.ui.select(`Loop-guard sensitivity (current: ${preset})`, [...PRESETS]);
				if (!choice) return;
				next = choice;
			}
			if (!(PRESETS as readonly string[]).includes(next)) {
				report(ctx, `loop-guard: unknown preset "${next}". Use one of: ${PRESETS.join(", ")}.`);
				return;
			}
			applyPreset(next as Preset);
			pi.appendEntry(PRESET_ENTRY_TYPE, { preset: next });
			report(ctx, `loop-guard: preset ${next}.`);
		},
	});
}
