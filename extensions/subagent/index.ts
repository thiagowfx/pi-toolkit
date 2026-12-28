/**
 * Subagent Extension
 *
 * Runs a task in a background `pi` child process, so the main session stays
 * free. The child's final answer comes back as a message that starts a new
 * turn (or queues as a follow-up while the agent is busy).
 *
 * - Tool `subagent`: the model calls it when you ask, e.g. "do foo in a subagent".
 * - Tool `subagent_stop`: stop a running child by name or id, without ps/kill.
 * - Command `/subagent <task>`: start one directly, without a model turn.
 * - Command `/subagents`: list runs; pick one to peek at it.
 * - Widget above the editor: one row per running child with its activity,
 *   each in its own pastel color.
 *   Click a row (fullscreen TUI) to peek: a live overlay with the child's
 *   tool calls, tool output tails, and replies. It follows the newest
 *   activity; ↑/↓, PgUp/PgDn, and the mouse wheel scroll back, End follows
 *   again, and `s s` stops the run.
 *
 * Each child saves its session, so `pi --session <id>` opens its transcript.
 * Children stop when this session shuts down (quit, /new, /resume, /reload).
 * While children run, pi reports `working` over OSC 7501 instead of `done`
 * or `idle`, so herdr-app and other agent dashboards do not show the session
 * as finished. `blocked` and `error` reports pass through.
 * Run records persist in the session, so /subagents still lists past runs
 * after /reload or /resume; a run live at shutdown comes back as stopped.
 *
 * When this session runs inside herdr (`HC_TERMINAL_ID` is set and `hc` is
 * on PATH), the child starts through `hc run` instead: herdr-core records
 * this session's terminal as its parent and shows it as a helper under this
 * agent's tab (`terminal.peek` opens the live event stream). hc terminals do
 * not inherit this process's environment, so the child gets it through a
 * 0600 env file that a shell wrapper sources (minus the parent sandbox's own
 * proxy/CA wiring, which a child outside that sandbox cannot use); the file
 * is deleted when the run ends. The wrapper tees the child's JSON event
 * stream to a logfile the extension polls: `hc run`'s foreground relay keeps
 * only the last ~1000 lines, so a pipe loses long runs. The terminal's
 * state gives the exit (`hc get`); `hc kill <name>` stops it (SIGTERM to the
 * hc client only detaches). Children also end when this session's program
 * exits (herdr-core's default parent lifetime).
 *
 * A minimal take on https://github.com/nicobailon/pi-subagents (MIT): one
 * background mode, no agent definitions, chains, or workflows.
 * Children load the same package, so a child can open its own `pty_session`
 * terminals. Those sessions live in the child process, are invisible to the
 * parent session, and die when the child exits (session_shutdown handler,
 * process exit hook, and the bridge's parent-death check).

 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext, type SessionEntry, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Box,
	Markdown,
	Text,
	matchesKey,
	okhslColor,
	type ProgramStatus,
	type Terminal,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

const CHILD_ENV = "PI_SUBAGENT_CHILD";
const HC_ENV = "HC_TERMINAL_ID";
const MESSAGE_TYPE = "subagent-result";
const START_TYPE = "subagent-start";
const RUN_ENTRY_TYPE = "subagent-run";
const WIDGET_KEY = "subagent";
const MAX_WIDGET_ROWS = 6;
const MAX_LOG_ENTRIES = 500;
// Peek overlay size, in percent of the terminal.
const PEEK_WIDTH_PCT = 85;
const PEEK_HEIGHT_PCT = 85;
const PEEK_TASK_ROWS = 3;
const MAX_RUNNING = 6;
// Total per session, finished runs included: stops a model that spawns in a loop.
const MAX_SPAWNED = 24;
const MAX_OUTPUT_CHARS = 50_000;
const COLLAPSED_LINES = 12;
// A result starts a new run a moment after the child ends; report after it, not before.
const RUN_START_GRACE_MS = 2000;

// Names are `<animal>-<id>`, like Docker's container names: easy to say and
// tell apart, and the id keeps them unique.
const NAMES = [
	"badger", "bat", "bee", "bison", "cobra", "crab", "crane", "deer", "dingo", "dove",
	"duck", "eagle", "elk", "falcon", "ferret", "finch", "frog", "gecko", "goat", "hare",
	"hawk", "heron", "ibis", "jackal", "kiwi", "koala", "lark", "lemur", "llama", "lynx",
	"mink", "mole", "moose", "moth", "newt", "ocelot", "orca", "owl", "panda",
	"pike", "puma", "quail", "raven", "robin", "seal", "shrew", "sloth", "squid", "stork",
	"swan", "tapir", "tern", "tiger", "toad", "trout", "viper", "walrus", "whale", "wolf",
	"wombat", "yak", "zebra",
];

type Status = "running" | "completed" | "failed" | "stopped";

// One pastel color per run (random hue, fixed saturation/lightness, same rule
// as spinner-verbs). Records written before runs had colors get a
// deterministic golden-angle hue from the run id.
const runColor = (hue: number) => okhslColor(hue, 0.7, 0.75);
const fallbackHue = (id: number) => (id * 137.508) % 360;

interface LogEntry {
	kind: "tool" | "output" | "failure" | "reply";
	text: string;
}

/** Scroll state of the peek overlay; `offset` counts rows up from the newest. */
interface PeekView {
	offset: number;
	maxOffset: number;
	page: number;
	total: number;
}

interface Run {
	id: number;
	name: string;
	/** Random hue for the run's pastel color; stable for its lifetime. */
	hue: number;
	task: string;
	cwd: string;
	model?: string;
	status: Status;
	startedAt: number;
	endedAt?: number;
	sessionId?: string;
	turns: number;
	cost: number;
	activity: string;
	output: string;
	error?: string;
	stderr: string;
	/** Activity log shown in the peek overlay; newest last. */
	log: LogEntry[];
	stopRequested?: boolean;
	proc?: ChildProcess;
	/** Set when the child runs through `hc run` as a herdr sub-agent. */
	herdr?: boolean;
	/** Env file the herdr wrapper sources; deleted when the run ends. */
	envFile?: string;
	/** The herdr child's teed JSON event stream; polled by watchHerdr. */
	logFile?: string;
}

interface ResultDetails {
	id: number;
	/** Absent in results saved before runs had names. */
	name?: string;
	task: string;
	status: Status;
	elapsedMs: number;
	turns: number;
	cost: number;
	sessionId?: string;
	output: string;
	error?: string;
}

// Durable form of a run: one entry at start ("running"), one at finish. On
// session start the entries fold back into the runs list.
interface RunRecord {
	version: 1;
	id: number;
	name: string;
	/** Absent in records written before runs had colors. */
	hue?: number;
	task: string;
	cwd: string;
	model?: string;
	status: Status;
	startedAt: number;
	endedAt?: number;
	sessionId?: string;
	turns: number;
	cost: number;
	output: string;
	error?: string;
}

function runRecord(run: Run): RunRecord {
	return {
		version: 1,
		id: run.id,
		name: run.name,
		hue: run.hue,
		task: run.task,
		cwd: run.cwd,
		model: run.model,
		status: run.status,
		startedAt: run.startedAt,
		endedAt: run.endedAt,
		sessionId: run.sessionId,
		turns: run.turns,
		cost: run.cost,
		output: run.output.length > MAX_OUTPUT_CHARS ? `${run.output.slice(0, MAX_OUTPUT_CHARS)}\n\n[truncated]` : run.output,
		error: run.error,
	};
}

// Same resolution as pi's example subagent: reuse the running pi entry point
// when there is one, so the child runs the same pi version as the parent.
function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const isBunVirtual = script?.startsWith("/$bunfs/root/");
	if (script && !isBunVirtual && existsSync(script)) {
		return { command: process.execPath, args: [script, ...args] };
	}
	if (!/^(node|bun)(\.exe)?$/i.test(basename(process.execPath))) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

// True inside herdr when hc is callable. Checked once per process: the answer
// does not change within a session.
let herdr: boolean | undefined;
function useHerdr(): boolean {
	herdr ??= Boolean(process.env[HC_ENV]) && spawnSync("hc", ["--version"], { stdio: "ignore" }).status === 0;
	return herdr;
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

// hc terminals get a fresh login environment, not this process's. The wrapper
// sources this file so the child sees the same env a direct spawn would get.
// hc terminals get a fresh login environment, not this process's. The wrapper
// sources this file so the child sees the same env a direct spawn would get.
// Inside the sandbox the env also holds the sandbox's own proxy, CA and SSH
// wiring; a herdr child runs outside the sandbox and its own sandbox instance
// rejects those, so they stay out.
const SANDBOX_ENV = new Set([
	"PI_SANDBOX_PROXY",
	"__IPC_PARENT",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"no_proxy",
	"SSL_CERT_FILE",
	"NODE_EXTRA_CA_CERTS",
	"NODE_USE_ENV_PROXY",
	"GIT_SSH_COMMAND",
]);

function writeEnvFile(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-"));
	const file = join(dir, "env");
	const sandboxed = Boolean(process.env.PI_SANDBOX_PROXY ?? process.env.DEADBOLT_PROXY);
	const env = { ...process.env, [CHILD_ENV]: "1" };
	const lines: string[] = [];
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
		if (sandboxed && (SANDBOX_ENV.has(key) || key.startsWith("DEADBOLT_"))) continue;
		lines.push(`export ${key}=${shellQuote(value)}`);
	}
	writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
	return file;
}

// The herdr child's event stream is its teed logfile; the terminal's state is
// the child's. Poll both: hc has no stream follow, and the foreground relay
// keeps only a scrollback window.
function watchHerdr(run: Run, finish: (status: Status, error?: string) => void, onEvent: (line: string) => void): void {
	const logFile = run.logFile!;
	let offset = 0;
	let buffer = "";
	let misses = 0;
	const drain = () => {
		let fd: number;
		try {
			fd = openSync(logFile, "r");
		} catch {
			return;
		}
		try {
			const size = fstatSync(fd).size;
			if (size > offset) {
				const chunk = Buffer.alloc(size - offset);
				readSync(fd, chunk, 0, chunk.length, offset);
				offset = size;
				const lines = (buffer + chunk.toString()).split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) onEvent(line);
			}
		} finally {
			closeSync(fd);
		}
	};
	const timer = setInterval(() => {
		drain();
		const res = spawnSync("hc", ["get", run.name], { encoding: "utf8", timeout: 5000 });
		if (res.status !== 0 || !res.stdout) {
			// A terminal that vanishes mid-run (hc rm, core restart) would hang the run.
			if (++misses >= 10) {
				clearInterval(timer);
				finish("failed", "herdr terminal lost");
			}
			return;
		}
		misses = 0;
		let term: { state?: string; exit_code?: number | null; signal?: number | null };
		try {
			term = JSON.parse(res.stdout);
		} catch {
			return;
		}
		if (term.state !== "finished") return;
		drain();
		if (buffer.trim()) onEvent(buffer);
		clearInterval(timer);
		if (run.stopRequested) finish("stopped", "stopped by user");
		else if (term.signal) finish("stopped", `terminated by signal ${term.signal}`);
		else if (term.exit_code) finish("failed", `exit code ${term.exit_code}: ${oneLine(run.stderr, 500)}`);
		else if (run.error) finish("failed", run.error);
		else finish("completed");
	}, 1000);
	timer.unref();
}

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatElapsed(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

function assistantText(message: AssistantMessage): string {
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function describeTool(name: string, args: Record<string, unknown> | undefined, max = 24, fullPath = false): string {
	const arg = name === "bash" ? args?.command : (args?.path ?? args?.file_path);
	if (typeof arg !== "string" || !arg.trim()) return name;
	return `${name} ${oneLine(name === "bash" || fullPath ? arg : basename(arg), max)}`;
}

function toolResultTail(result: unknown, lines: number): string[] {
	const content = (result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content;
	if (!Array.isArray(content)) return [];
	const text = content
		.filter((part) => part.type === "text" && part.text)
		.map((part) => part.text)
		.join("\n")
		.trimEnd();
	return text ? text.split("\n").slice(-lines) : [];
}

function padToWidth(text: string, width: number): string {
	const fitted = truncateToWidth(text, width, "…");
	return fitted + " ".repeat(Math.max(0, width - visibleWidth(fitted)));
}

function statusIcon(status: Status): string {
	return status === "completed" ? "✓" : status === "running" ? "⧗" : "✗";
}

function summary(run: Run | ResultDetails, elapsedMs: number): string {
	const parts = [run.status, formatElapsed(elapsedMs), `${run.turns} turn${run.turns === 1 ? "" : "s"}`];
	if (run.cost > 0) parts.push(`$${run.cost.toFixed(3)}`);
	return parts.join(" · ");
}

// Print and JSON modes have no UI and ctx.ui.notify() is a no-op there.
// Multi-line reports print bare; one-line notices get the extension prefix.
function report(ctx: ExtensionContext, message: string, level: "info" | "warning"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else console.error(message.includes("\n") ? message : `[subagent] ${message}`);
}

export default function (pi: ExtensionAPI) {
	// Children load this package too; do not let them spawn grandchildren.
	if (process.env[CHILD_ENV] === "1") return;

	const runs: Run[] = [];
	let nextId = 1;
	let ui: ExtensionContext["ui"] | undefined;
	let mode: ExtensionContext["mode"] | undefined;
	let active = false;
	let closePeek: (() => void) | undefined;
	let sessionManager: ExtensionContext["sessionManager"] | undefined;
	// Entries before this index were in the session before it started here.
	let labelCursor = 0;

	const running = () => runs.filter((r) => r.status === "running");

	// Why a new run cannot start, if it cannot.
	const spawnBlocker = (): string | undefined => {
		if (runs.length >= MAX_SPAWNED) {
			return `This session reached its limit of ${MAX_SPAWNED} subagents. Do the work here instead.`;
		}
		if (running().length >= MAX_RUNNING) return `${MAX_RUNNING} subagents already running. Wait for one to finish.`;
		return undefined;
	};

	// Program status (OSC 7501, https://www.superlogical.com/rex/docs/build/program-status).
	// Pi reports it and offers extensions no way to hold it at `working`, so we wrap the
	// terminal's setProgramStatus. Other extensions wrap it too, so a wrapper that
	// cannot be removed on shutdown must keep passing reports through.
	let terminal: Terminal | undefined;
	let forward: Terminal["setProgramStatus"] | undefined;
	let unhookProgramStatus = () => {};
	// Pi reports `idle` at startup and on session switch, before session_start reaches us.
	let piStatus: ProgramStatus = { state: "idle", app: "pi" };

	function programStatus(): ProgramStatus {
		const count = active ? running().length : 0;
		if (count === 0 || (piStatus.state !== "done" && piStatus.state !== "idle")) return piStatus;
		const message = `${count} subagent${count === 1 ? "" : "s"} running`;
		return { state: "working", app: piStatus.app, message };
	}

	function reportProgramStatus() {
		forward?.(programStatus());
	}

	function hookProgramStatus(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || terminal) return;
		// Component factories are the only way to reach the TUI, and with it the terminal.
		// This widget renders no lines and goes away at once.
		let found: Terminal | undefined;
		ctx.ui.setWidget(
			"subagent-terminal",
			(tui) => {
				found = tui.terminal;
				return { render: () => [], invalidate: () => {} };
			},
			{ placement: "belowEditor" },
		);
		ctx.ui.setWidget("subagent-terminal", undefined);
		if (!found) return;
		const target = found;
		const previous = target.setProgramStatus;
		const send = (status: ProgramStatus) => previous.call(target, status);
		const wrapper = (status: ProgramStatus) => {
			piStatus = status;
			send(programStatus());
		};
		terminal = target;
		forward = send;
		target.setProgramStatus = wrapper;
		unhookProgramStatus = () => {
			if (target.setProgramStatus === wrapper) target.setProgramStatus = previous;
			send(piStatus);
			terminal = forward = undefined;
		};
	}

	const pickName = (id: number): string => {
		const used = new Set(runs.map((r) => r.name.replace(/-\d+$/, "")));
		const free = NAMES.filter((word) => !used.has(word));
		const pool = free.length > 0 ? free : NAMES;
		return `${pool[Math.floor(Math.random() * pool.length)]}-${id}`;
	};

	// Sticky widget above the editor, like the todo list: registered once while
	// any child runs, repainted via requestRender(), removed when none run.
	let tui: TUI | undefined;
	let widgetRegistered = false;
	let ticker: ReturnType<typeof setInterval> | undefined;

	const stopTicker = () => {
		if (ticker) clearInterval(ticker);
		ticker = undefined;
	};

	const renderWidget = (theme: Theme, width: number): string[] => {
		const list = running();
		if (list.length === 0) return [];
		const now = Date.now();
		const fit = (line: string) => truncateToWidth(line, width, "…");
		const shown = list.slice(0, MAX_WIDGET_ROWS);
		const hidden = list.length - shown.length;
		const lines = [fit(theme.fg("accent", `● Subagents (${list.length} running)`))];
		shown.forEach((run, i) => {
			const branch = i === shown.length - 1 && hidden === 0 ? "└─" : "├─";
			const head = `${theme.style(run.name, { fg: runColor(run.hue) })} ${run.activity} ${theme.fg("dim", formatElapsed(now - run.startedAt))}`;
			lines.push(fit(`${theme.fg("dim", branch)} ${head} ${theme.fg("muted", `— ${oneLine(run.task, width)}`)}`));
		});
		if (hidden > 0) lines.push(fit(theme.fg("dim", `└─ +${hidden} more (/subagents)`)));
		lines.push("");
		return lines;
	};

	const refreshWidget = () => {
		if (!active || !ui) return;
		if (running().length === 0) {
			stopTicker();
			if (widgetRegistered) ui.setWidget(WIDGET_KEY, undefined);
			widgetRegistered = false;
			tui = undefined;
			return;
		}
		if (!widgetRegistered) {
			const host = ui;
			host.setWidget(
				WIDGET_KEY,
				(t, theme) => {
					tui = t;
					return {
						render: (width: number) => renderWidget(host.theme ?? theme, width),
						invalidate: () => {},
						// Row 0 is the heading; row i is the i-th shown child. While the
						// peek overlay is open, any click on the widget closes it: pi
						// routes clicks outside an overlay to the layout below, and this
						// widget is the only part of it this extension can see.
						handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
							if (event.type !== "click" || event.button !== "left") return undefined;
							if (event.shift || event.alt || event.ctrl) return undefined;
							if (closePeek) {
								closePeek();
								return { handled: true };
							}
							const run = running().slice(0, MAX_WIDGET_ROWS)[event.y - 1];
							if (!run) return undefined;
							peek(run);
							return { handled: true };
						},
					};
				},
				{ placement: "aboveEditor" },
			);
			widgetRegistered = true;
		} else {
			tui?.requestRender();
		}
		if (!ticker) {
			ticker = setInterval(() => tui?.requestRender(), 1000);
			ticker.unref();
		}
	};

	const setActivity = (run: Run, activity: string) => {
		if (run.activity === activity) return;
		run.activity = activity;
		tui?.requestRender();
	};

	const addLog = (run: Run, kind: LogEntry["kind"], ...texts: string[]) => {
		run.log.push(...texts.map((text) => ({ kind, text })));
		if (run.log.length > MAX_LOG_ENTRIES) run.log.splice(0, run.log.length - MAX_LOG_ENTRIES);
	};

	// Each entry kind gets its own marker and color; continuation rows keep the
	// marker's indent so a wrapped entry reads as one block.
	const logRows = (run: Run, theme: Theme, inner: number): string[] => {
		const hang = (text: string, marker: string, style: (line: string) => string): string[] => {
			const indent = " ".repeat(visibleWidth(marker));
			const wrapped = text.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, inner - indent.length)));
			return wrapped.map((line, i) => `${i === 0 ? marker : indent}${style(line)}`);
		};
		const rows: string[] = [];
		let previous: LogEntry["kind"] | undefined;
		for (const entry of run.log) {
			const text = entry.text.replace(/\t/g, "  ");
			if (previous && (entry.kind === "reply") !== (previous === "reply")) rows.push("");
			previous = entry.kind;
			if (entry.kind === "reply") {
				rows.push(...hang(text, `${theme.style("●", { fg: runColor(run.hue) })} `, (line) => line));
			} else if (entry.kind === "tool") {
				const space = text.indexOf(" ");
				const name = space < 0 ? text : text.slice(0, space);
				const rest = space < 0 ? "" : text.slice(space);
				rows.push(...hang(`${theme.bold(theme.fg("accent", name))}${rest}`, theme.fg("accent", "→ "), (line) => line));
			} else if (entry.kind === "output") {
				const marker = theme.fg("dim", "  ⎿ ");
				rows.push(marker + truncateToWidth(theme.fg("dim", text), inner - visibleWidth(marker), "…"));
			} else {
				rows.push(...hang(text, theme.fg("error", "  ✗ "), (line) => theme.fg("error", line)));
			}
		}
		return rows;
	};

	const renderPeek = (run: Run, theme: Theme, width: number, rows: number, armedStop: boolean, view: PeekView): string[] => {
		const inner = Math.max(10, width - 4);
		const border = (text: string) => theme.fg("border", text);
		const row = (text = "") => `${border("│")} ${padToWidth(text, inner)} ${border("│")}`;
		const wrap = (text: string) => wrapTextWithAnsi(text, inner);

		const elapsed = (run.endedAt ?? Date.now()) - run.startedAt;
		const title = ` ${statusIcon(run.status)} subagent ${run.name} · ${summary(run, elapsed)} `;
		const top = `╭─${theme.style(truncateToWidth(title, inner, "…"), { fg: runColor(run.hue) })}`;
		const lines = [top + border(`${"─".repeat(Math.max(0, width - 1 - visibleWidth(top)))}╮`)];
		const task = wrap(theme.fg("muted", run.task));
		if (task.length > PEEK_TASK_ROWS) {
			task.length = PEEK_TASK_ROWS;
			task[PEEK_TASK_ROWS - 1] = truncateToWidth(task[PEEK_TASK_ROWS - 1], inner - 1, "") + theme.fg("muted", "…");
		}
		lines.push(...task.map(row));
		if (run.model) lines.push(row(theme.fg("dim", `model: ${run.model}`)));
		lines.push(border(`├${"─".repeat(width - 2)}┤`));

		const body = run.log.length > 0 ? logRows(run, theme, inner) : [theme.fg("dim", "(no activity yet)")];
		// A view scrolled back stays on the same rows while new ones arrive.
		if (view.offset > 0 && body.length > view.total) view.offset += body.length - view.total;
		view.total = body.length;

		const footer: string[] = [];
		if (run.error) footer.push(...wrap(theme.fg("error", run.error)).slice(0, 2));
		if (run.sessionId) footer.push(theme.fg("dim", `pi --session ${run.sessionId}`));
		const keys = ["↑↓ pgup pgdn scroll"];
		if (run.status === "running") keys.push(armedStop ? "s again to stop" : "s stop");
		keys.push("esc close");
		footer.push(theme.fg(armedStop ? "warning" : "dim", keys.join(" · ")));

		// The log fills what the overlay height leaves after header and footer.
		const budget = Math.max(3, Math.floor((rows * PEEK_HEIGHT_PCT) / 100) - lines.length - footer.length - 2);
		view.page = budget;
		view.maxOffset = Math.max(0, body.length - budget);
		view.offset = Math.min(Math.max(0, view.offset), view.maxOffset);
		const end = body.length - view.offset;
		const shown = body.slice(Math.max(0, end - budget), end);
		if (view.offset > 0) shown[shown.length - 1] = theme.fg("warning", `↓ ${view.offset + 1} newer rows · end to follow`);
		lines.push(...shown.map(row));
		for (let i = shown.length; i < budget; i++) lines.push(row());

		lines.push(border(`├${"─".repeat(width - 2)}┤`));
		lines.push(...footer.map(row));
		lines.push(border(`╰${"─".repeat(width - 2)}╯`));
		return lines;
	};

	const peek = (run: Run) => {
		if (!ui || mode !== "tui" || closePeek) return;
		let timer: ReturnType<typeof setInterval> | undefined;
		const cleanup = () => {
			if (timer) clearInterval(timer);
			timer = undefined;
			closePeek = undefined;
		};
		void ui
			.custom<void>(
				(t, theme, keybindings, done) => {
					let armedStop = false;
					const view: PeekView = { offset: 0, maxOffset: 0, page: 1, total: 0 };
					const scroll = (rows: number) => {
						view.offset = Math.min(Math.max(0, view.offset + rows), view.maxOffset);
						t.requestRender();
					};
					const half = () => Math.max(1, Math.floor(view.page / 2));
					closePeek = () => {
						cleanup();
						done();
					};
					timer = setInterval(() => t.requestRender(), 1000);
					timer.unref();
					return {
						render: (width: number) => renderPeek(run, theme, width, t.terminal.rows, armedStop, view),
						handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
							if (event.type !== "wheel" || !event.wheelDelta) return undefined;
							scroll(-event.wheelDelta);
							return { handled: true };
						},
						handleInput: (data: string) => {
							if (keybindings.matches(data, "tui.select.cancel") || data === "q") {
								closePeek?.();
							} else if (keybindings.matches(data, "tui.select.up") || data === "k") {
								scroll(1);
							} else if (keybindings.matches(data, "tui.select.down") || data === "j") {
								scroll(-1);
							} else if (keybindings.matches(data, "tui.select.pageUp")) {
								scroll(half());
							} else if (keybindings.matches(data, "tui.select.pageDown")) {
								scroll(-half());
							} else if (matchesKey(data, "home") || data === "g") {
								scroll(view.maxOffset);
							} else if (matchesKey(data, "end") || data === "G") {
								scroll(-view.offset);
							} else if (data === "s" && run.status === "running") {
								if (armedStop) stop(run);
								armedStop = !armedStop;
								t.requestRender();
							}
						},
						invalidate: () => {},
						dispose: cleanup,
					};
				},
				{
					overlay: true,
					overlayOptions: { anchor: "center", width: `${PEEK_WIDTH_PCT}%`, maxHeight: `${PEEK_HEIGHT_PCT}%` },
				},
			)
			.finally(cleanup);
	};

	const deliver = (run: Run) => {
		if (!active) return;
		const elapsedMs = (run.endedAt ?? Date.now()) - run.startedAt;
		let output = run.output || "(no output)";
		if (output.length > MAX_OUTPUT_CHARS) {
			output = `${output.slice(0, MAX_OUTPUT_CHARS)}\n\n[output truncated; full transcript in the child session]`;
		}
		const lines = [
			`Subagent ${run.name} ${summary(run, elapsedMs)}.`,
			`Task: ${run.task}`,
		];
		if (run.sessionId) lines.push(`Transcript: pi --session ${run.sessionId}`);
		if (run.error) lines.push(`Error: ${run.error}`);
		lines.push("", output);
		const details: ResultDetails = {
			id: run.id,
			name: run.name,
			task: run.task,
			status: run.status,
			elapsedMs,
			turns: run.turns,
			cost: run.cost,
			sessionId: run.sessionId,
			output,
			error: run.error,
		};
		// A stop the user asked for adds the result to the context without a new turn.
		pi.sendMessage(
			{ customType: MESSAGE_TYPE, content: lines.join("\n"), display: true, details },
			{ deliverAs: "followUp", triggerTurn: !run.stopRequested },
		);
	};

	const start = (task: string, ctx: ExtensionContext, model?: string): Run => {
		const id = nextId++;
		const name = pickName(id);
		const args = ["--mode", "json", "-p", "--name", `subagent ${name}: ${oneLine(task, 60)}`];
		const inherited = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		const effectiveModel = model ?? inherited;
		if (effectiveModel) args.push("--model", effectiveModel);
		if (!model) args.push("--thinking", pi.getThinkingLevel());
		args.push("--", `Task: ${task}`);

		const run: Run = {
			id,
			name,
			hue: Math.random() * 360,
			task,
			cwd: ctx.cwd,
			model: effectiveModel,
			status: "running",
			startedAt: Date.now(),
			turns: 0,
			cost: 0,
			activity: "starting",
			output: "",
			stderr: "",
			log: [],
		};
		runs.push(run);
		pi.appendEntry<RunRecord>(RUN_ENTRY_TYPE, runRecord(run));
		// /subagent starts a child while pi is idle.
		reportProgramStatus();

		const finish = (status: Status, error?: string) => {
			if (run.status !== "running") return;
			run.status = status;
			run.error = error;
			run.endedAt = Date.now();
			run.proc = undefined;
			if (run.envFile) rmSync(dirname(run.envFile), { recursive: true, force: true });
			if (active) pi.appendEntry<RunRecord>(RUN_ENTRY_TYPE, runRecord(run));
			refreshWidget();
			deliver(run);
			setTimeout(reportProgramStatus, RUN_START_GRACE_MS).unref();
		};

		const onEvent = (line: string) => {
			if (!line.trim()) return;
			let event: {
				type?: string;
				id?: string;
				toolName?: string;
				args?: Record<string, unknown>;
				result?: unknown;
				isError?: boolean;
				message?: AssistantMessage;
			};
			try {
				event = JSON.parse(line);
			} catch {
				// In herdr mode hc merges the child's stderr into stdout.
				if (run.herdr) run.stderr = (run.stderr + line + "\n").slice(-4000);
				return;
			}
			if (event.type === "session" && event.id) run.sessionId = event.id;
			if (event.type === "turn_start" || event.type === "tool_execution_end") setActivity(run, "thinking");
			if (event.type === "tool_execution_start" && event.toolName) {
				setActivity(run, describeTool(event.toolName, event.args));
				addLog(run, "tool", describeTool(event.toolName, event.args, 400, true));
			}
			if (event.type === "tool_execution_end") {
				if (event.isError) addLog(run, "failure", `${event.toolName ?? "tool"} failed`);
				addLog(run, "output", ...toolResultTail(event.result, 3));
			}
			if (event.type !== "message_end" || event.message?.role !== "assistant") return;
			const message = event.message;
			run.turns++;
			run.cost += message.usage?.cost?.total ?? 0;
			const text = assistantText(message);
			if (text) {
				run.output = text;
				addLog(run, "reply", text);
			}
			// The last reply decides: an auto-retried error is followed by a good reply.
			run.error = message.stopReason === "error" ? (message.errorMessage ?? "model error") : undefined;
			if (active && message.usage) {
				pi.appendUsage({
					kind: "subagent",
					provider: message.provider,
					model: message.model,
					usage: message.usage,
					note: run.name,
				});
			}
		};

		const invocation = piInvocation(args);
		let proc: ChildProcess;
		try {
			if (useHerdr()) {
				run.herdr = true;
				run.envFile = writeEnvFile();
				run.logFile = join(dirname(run.envFile), "events.jsonl");
				proc = spawn("hc", [
					"run", "--bg", "--name", run.name, "--label", "pi.subagent=1", "--no-notify",
					"--cwd", ctx.cwd, "--",
					"/bin/zsh", "-c",
					'. "$1"; shift; log="$1"; shift; "$@" 2>&1 | /usr/bin/tee "$log"; exit ${pipestatus[1]}',
					"zsh", run.envFile, run.logFile, invocation.command, ...invocation.args,
				], { cwd: ctx.cwd, stdio: ["ignore", "ignore", "pipe"] });
			} else {
				proc = spawn(invocation.command, invocation.args, {
					cwd: ctx.cwd,
					env: { ...process.env, [CHILD_ENV]: "1" },
					stdio: ["ignore", "pipe", "pipe"],
				});
			}
		} catch (error) {
			finish("failed", `spawn failed: ${error instanceof Error ? error.message : String(error)}`);
			return run;
		}
		run.proc = proc;
		proc.on("error", (error) => finish("failed", `spawn failed: ${error.message}`));

		if (run.herdr) {
			proc.stderr?.on("data", (chunk: Buffer) => {
				run.stderr = (run.stderr + chunk.toString()).slice(-4000);
			});
			proc.on("close", (code) => {
				// The hc client returns once the terminal exists; the terminal is the child.
				if (code !== 0) finish("failed", `hc run failed: ${oneLine(run.stderr, 500)}`);
				else watchHerdr(run, finish, onEvent);
			});
			refreshWidget();
			return run;
		}

		let buffer = "";
		proc.stdout?.on("data", (chunk: Buffer) => {
			const lines = (buffer + chunk.toString()).split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) onEvent(line);
		});
		proc.stderr?.on("data", (chunk: Buffer) => {
			run.stderr = (run.stderr + chunk.toString()).slice(-4000);
		});
		proc.on("close", (code, signal) => {
			if (buffer.trim()) onEvent(buffer);
			if (run.stopRequested) finish("stopped", "stopped by user");
			else if (signal) finish("stopped", `terminated by ${signal}`);
			else if (code !== 0) finish("failed", `exit code ${code}: ${oneLine(run.stderr, 500)}`);
			else if (run.error) finish("failed", run.error);
			else finish("completed");
		});

		refreshWidget();
		return run;
	};

	const stop = (run: Run) => {
		if (run.status !== "running" || !run.proc) return;
		run.stopRequested = true;
		if (run.herdr) {
			// The terminal is the child; SIGTERM to the hc client only detaches.
			spawn("hc", ["kill", run.name], { stdio: "ignore" }).on("error", () => {});
			return;
		}
		const proc = run.proc;
		proc.kill("SIGTERM");
		const timer = setTimeout(() => {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
		}, 5000);
		timer.unref();
	};

	// Label subagent entries so /tree shows them by name ("▶ heron-1" at the
	// start, "✓ heron-1" or "✗ heron-1" at the result), and its labeled-only
	// filter lists them. Only entries added since session_start get a label.
	const treeLabel = (entry: SessionEntry): string | undefined => {
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "subagent") {
			const name = (entry.message.details as { name?: string } | undefined)?.name;
			return name && !entry.message.isError ? `▶ ${name}` : undefined;
		}
		if (entry.type !== "custom_message") return undefined;
		const details = entry.details as { name?: string; status?: Status } | undefined;
		if (!details?.name) return undefined;
		if (entry.customType === START_TYPE) return `▶ ${details.name}`;
		if (entry.customType === MESSAGE_TYPE && details.status) return `${statusIcon(details.status)} ${details.name}`;
		return undefined;
	};

	const labelTreeEntries = () => {
		if (!active || !sessionManager) return;
		const entries = sessionManager.getEntries();
		for (const entry of entries.slice(labelCursor)) {
			const label = treeLabel(entry);
			if (label && !sessionManager.getLabel(entry.id)) pi.setLabel(entry.id, label);
		}
		labelCursor = entries.length;
	};

	// The entry is in the session after the message_end handlers return.
	const labelSoon = () => {
		setTimeout(labelTreeEntries, 0).unref();
	};
	pi.on("message_end", () => labelSoon());
	pi.on("agent_settled", () => labelSoon());

	pi.on("session_start", (_event, ctx) => {
		hookProgramStatus(ctx);
		active = true;
		ui = ctx.hasUI ? ctx.ui : undefined;
		mode = ctx.mode;
		sessionManager = ctx.sessionManager;
		labelCursor = ctx.sessionManager.getEntries().length;
		// Fold the durable records back into the runs list. A record still
		// "running" belongs to a child that died with the last session.
		const records = new Map<number, RunRecord>();
		const legacy = new Map<number, { details: ResultDetails; timestamp: number }>();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === RUN_ENTRY_TYPE) {
				const data = entry.data as RunRecord | undefined;
				if (data?.version === 1) records.set(data.id, data);
			}
			// Runs from before records existed left only their result message.
			if (entry.type === "custom_message" && entry.customType === MESSAGE_TYPE) {
				const details = entry.details as ResultDetails | undefined;
				if (details) legacy.set(details.id, { details, timestamp: Date.parse(entry.timestamp) || Date.now() });
			}
		}
		runs.length = 0;
		for (const data of records.values()) {
			const interrupted = data.status === "running";
			runs.push({
				id: data.id,
				name: data.name,
				hue: data.hue ?? fallbackHue(data.id),
				task: data.task,
				cwd: data.cwd,
				model: data.model,
				status: interrupted ? "stopped" : data.status,
				startedAt: data.startedAt,
				endedAt: interrupted ? Date.now() : data.endedAt,
				sessionId: data.sessionId,
				turns: data.turns,
				cost: data.cost,
				activity: "",
				output: data.output,
				error: interrupted ? "interrupted: session ended" : data.error,
				stderr: "",
				log: [],
			});
		}
		for (const { details: d, timestamp } of legacy.values()) {
			if (records.has(d.id)) continue;
			runs.push({
				id: d.id,
				name: d.name ?? `#${d.id}`,
				hue: fallbackHue(d.id),
				task: d.task,
				cwd: ctx.cwd,
				status: d.status,
				startedAt: timestamp - d.elapsedMs,
				endedAt: timestamp,
				sessionId: d.sessionId,
				turns: d.turns,
				cost: d.cost,
				activity: "",
				output: d.output,
				error: d.error,
				stderr: "",
				log: [],
			});
		}
		runs.sort((a, b) => a.startedAt - b.startedAt);
		nextId = runs.reduce((max, r) => Math.max(max, r.id), 0) + 1;
		widgetRegistered = false;
		tui = undefined;
		refreshWidget();
	});

	pi.on("session_shutdown", () => {
		stopTicker();
		if (widgetRegistered) ui?.setWidget(WIDGET_KEY, undefined);
		widgetRegistered = false;
		tui = undefined;
		active = false;
		sessionManager = undefined;
		unhookProgramStatus();
		for (const run of running()) stop(run);
	});

	pi.registerMessageRenderer<ResultDetails>(MESSAGE_TYPE, (message, { expanded }, theme) => {
		const d = message.details;
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		if (!d) {
			box.addChild(new Text(String(message.content)));
			return box;
		}
		const color = d.status === "completed" ? "success" : "error";
		const hue = runs.find((r) => r.id === d.id)?.hue;
		const nameStyle = (text: string) => (hue === undefined ? theme.fg("accent", text) : theme.style(text, { fg: runColor(hue) }));
		box.addChild(
			new Text(
				`${theme.fg(color, statusIcon(d.status))} ${nameStyle(`subagent ${d.name ?? `#${d.id}`}`)} ${theme.fg("dim", summary(d, d.elapsedMs))}`,
			),
		);
		box.addChild(new Text(theme.fg("muted", expanded ? d.task : oneLine(d.task, 120))));
		if (d.error) box.addChild(new Text(theme.fg("error", d.error)));
		let body = d.output;
		const lines = body.split("\n");
		if (!expanded && lines.length > COLLAPSED_LINES) {
			body = `${lines.slice(0, COLLAPSED_LINES).join("\n")}\n\n… ${lines.length - COLLAPSED_LINES} more lines`;
		}
		box.addChild(new Markdown(body, 0, 0, getMarkdownTheme()));
		if (expanded && d.sessionId) box.addChild(new Text(theme.fg("dim", `pi --session ${d.sessionId}`)));
		return box;
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Start a background subagent: a separate pi process with a fresh context that works on one task. " +
			"Returns at once. The subagent's final answer arrives later as a subagent-result message. " +
			"The subagent cannot see this conversation, so the task must be self-contained: " +
			"state the goal, relevant paths, constraints, and what to report back.",
		promptSnippet: "Start a background subagent for a self-contained task; its result arrives later as a message",
		promptGuidelines: [
			"Use subagent when the user asks to do something in a subagent or in the background.",
			"After you call subagent, do not wait, sleep, or poll for its result, and do not do the same work yourself. Continue with other requests or end your turn.",
		],
		parameters: Type.Object({
			task: Type.String({ description: "Self-contained task for the subagent" }),
			model: Type.Optional(
				Type.String({ description: "Model pattern, e.g. 'sonnet' or 'provider/id'. Default: the current model" }),
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const blocker = spawnBlocker();
			if (blocker) throw new Error(blocker);
			const run = start(params.task, ctx, params.model);
			return {
				content: [
					{
						type: "text",
						text: `Started subagent ${run.name} in the background${run.model ? ` (${run.model})` : ""}. Its result arrives as a message when it finishes.`,
					},
				],
				details: { id: run.id, name: run.name },
			};
		},
	});

	pi.registerTool({
		name: "subagent_stop",
		label: "Subagent Stop",
		description:
			"Stop a running background subagent by name (e.g. 'eagle-3') or numeric id. " +
			"Sends SIGTERM, escalates to SIGKILL after 5s; the run ends as stopped. " +
			"Run names come from the subagent tool result or the /subagents list.",
		promptSnippet: "Stop a running background subagent by name or id",
		parameters: Type.Object({
			name: Type.String({ description: "Run name (e.g. 'eagle-3') or numeric id of the subagent to stop" }),
		}),

		async execute(_toolCallId, params) {
			const list = running();
			const run = list.find((r) => r.name === params.name || String(r.id) === params.name);
			if (!run) {
				if (list.length === 0) throw new Error("No subagents running.");
				throw new Error(`No running subagent "${params.name}". Running: ${list.map((r) => r.name).join(", ")}`);
			}
			stop(run);
			return {
				content: [
					{
						type: "text",
						text: `Stopping subagent ${run.name} (SIGTERM, SIGKILL after 5s). The run ends as stopped; its result arrives as a message.`,
					},
				],
				details: { id: run.id, name: run.name },
			};
		},
	});

	pi.registerCommand("subagent", {
		description: "Start a background subagent: /subagent <task>",
		handler: async (args, ctx) => {
			const task = args.trim();
			if (!task) {
				report(ctx, "Usage: /subagent <task>", "warning");
				return;
			}
			const blocker = spawnBlocker();
			if (blocker) {
				report(ctx, blocker, "warning");
				return;
			}
			const run = start(task, ctx);
			report(ctx, `Started subagent ${run.name}`, "info");
			// Tell the model, and mark the start in /tree; the tool path gets both from its tool result.
			pi.sendMessage(
				{
					customType: START_TYPE,
					content: `The user started subagent ${run.name} in the background. Task: ${task}`,
					display: false,
					details: { id: run.id, name: run.name },
				},
				{ deliverAs: "followUp", triggerTurn: false },
			);
			labelSoon();
		},
	});

	pi.registerCommand("subagents", {
		description: "List subagents; pick one to peek at its activity or stop it",
		handler: async (_args, ctx) => {
			if (runs.length === 0) {
				report(ctx, "No subagents in this session", "info");
				return;
			}
			const now = Date.now();
			const labels = [...runs].reverse().map((r) => {
				const label = `${statusIcon(r.status)} ${r.name} ${summary(r, (r.endedAt ?? now) - r.startedAt)} — ${oneLine(r.task, 60)}`;
				return { label, run: r };
			});
			// Print and JSON modes have no select dialog; the plain list still reports.
			if (!ctx.hasUI) {
				console.error(labels.map((l) => l.label).join("\n"));
				return;
			}
			const choice = await ctx.ui.select(
				"Subagents",
				labels.map((l) => l.label),
			);
			const run = labels.find((l) => l.label === choice)?.run;
			if (!run) return;
			if (ctx.mode === "tui") {
				peek(run);
			} else if (run.status === "running") {
				if (await ctx.ui.confirm(`Stop subagent ${run.name}?`, oneLine(run.task, 200))) stop(run);
			} else if (run.sessionId) {
				report(ctx, `Transcript: pi --session ${run.sessionId}`, "info");
			}
		},
	});
}
