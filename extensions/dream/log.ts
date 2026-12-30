/**
 * Live view of a dream run, for `just dream-log`: the runner's steps from status.log, and
 * for each step its tool calls, edits, model errors, turns, and cost from its pi session.
 * Prints a heartbeat while the model works without a new event, and exits when the run
 * ends or the runner dies.
 *
 * Usage: node extensions/dream/log.ts [run-id] [--once]
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STATE_DIR = join(homedir(), ".pi", "agent", "dream");
const RUNS_DIR = join(STATE_DIR, "runs");
const LOCK_FILE = join(STATE_DIR, "lock");
const SESSIONS_DIR = join(homedir(), ".pi", "agent", "sessions");
const POLL_MS = 1000;
const QUIET_MS = 60_000;
const MAX_ARG = 100;

const tty = process.stdout.isTTY === true;
const paint = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = paint("2");
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const bold = paint("1");

interface Plan {
	runId: string;
	vault: string;
	since: string;
	report: string;
	model?: string;
	thinking?: string;
	batches: { id: string; topics: string[]; notes: string[] }[];
}

interface Step {
	key: string;
	startedAt: number;
	file?: string;
	offset: number;
	partial: string;
	turns: number;
	cost: number;
	tools: number;
	edits: number;
	errors: number;
	lastEvent: number;
	lastQuiet: number;
}

interface Entry {
	type?: string;
	timestamp?: string;
	message?: {
		role?: string;
		toolName?: string;
		isError?: boolean;
		stopReason?: string;
		errorMessage?: string;
		usage?: { cost?: { total?: number } };
		content?: Array<{ type: string; text?: string; name?: string; arguments?: Record<string, unknown> }>;
	};
}

const out = (line: string) => process.stdout.write(`${line}\n`);
const oneLine = (s: string, max = MAX_ARG) => {
	const flat = s.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 8);
const duration = (ms: number) => {
	const s = Math.max(0, Math.round(ms / 1000));
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
};
const money = (n: number) => `$${n.toFixed(2)}`;

function readdir(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

function pickRun(arg: string | undefined): string {
	if (arg) return join(RUNS_DIR, arg);
	const runs = readdir(RUNS_DIR).filter((d) => /^\d{4}-\d{2}-\d{2}-\d{4}$/.test(d)).sort();
	if (runs.length === 0) {
		console.error(`no dream runs under ${RUNS_DIR}`);
		process.exit(1);
	}
	return join(RUNS_DIR, runs[runs.length - 1]);
}

function runnerAlive(runDir: string): boolean {
	let pid: number;
	try {
		pid = Number.parseInt(readFileSync(LOCK_FILE, "utf8").trim(), 10);
	} catch {
		return false;
	}
	if (!(pid > 0)) return true; // A run is starting; the lock gets its PID in a moment.
	try {
		process.kill(pid, 0);
	} catch (error) {
		// EPERM: the runner is alive but this process cannot signal it. Only ESRCH means dead.
		if ((error as { code?: string }).code !== "EPERM") return false;
	}
	const newest = readdir(RUNS_DIR).sort().pop();
	return newest !== undefined && join(RUNS_DIR, newest) === runDir;
}

/** Same encoding pi uses for the default session directory of a working directory. */
function defaultSessionDir(cwd: string): string {
	return join(SESSIONS_DIR, `--${cwd.replace(/^\//, "").replace(/\//g, "-")}--`);
}

function findSession(runDir: string, plan: Plan, key: string, since: number): string | undefined {
	const marker = `"name":"dream ${plan.runId} ${key}"`;
	for (const dir of [join(runDir, "sessions"), defaultSessionDir(plan.vault)]) {
		for (const name of readdir(dir)) {
			if (!name.endsWith(".jsonl")) continue;
			const path = join(dir, name);
			try {
				if (statSync(path).mtimeMs < since) continue;
				const fd = openSync(path, "r");
				const buf = Buffer.alloc(4096);
				const n = readSync(fd, buf, 0, buf.length, 0);
				closeSync(fd);
				if (buf.subarray(0, n).toString("utf8").includes(marker)) return path;
			} catch {
				// Removed or unreadable; try the next one.
			}
		}
	}
	return undefined;
}

function toolArg(name: string, args: Record<string, unknown> | undefined): string {
	if (name === "bash") return typeof args?.command === "string" ? oneLine(args.command) : "";
	if (name === "codemode" && typeof args?.code === "string") {
		// The commands inside the code say what the call does; fall back to the code itself.
		const commands = [...args.code.matchAll(/tools\.bash\(\{\s*command:\s*(["'`])((?:\\.|(?!\1)[\s\S])*)\1/g)].map((m) => m[2]);
		return oneLine(commands.length > 0 ? commands.join("; ") : args.code);
	}
	const value = args?.path ?? args?.file_path ?? args?.pattern ?? args?.query;
	return typeof value === "string" ? oneLine(value) : "";
}

function lastLine(entry: Entry): string {
	const text = (entry.message?.content ?? [])
		.filter((c) => c.type === "text" && c.text)
		.map((c) => c.text)
		.join("\n")
		.trimEnd();
	return oneLine(text.split("\n").filter((l) => l.trim()).pop() ?? "");
}

function show(step: Step, entry: Entry): void {
	const at = entry.timestamp ? Date.parse(entry.timestamp) : Date.now();
	const t = dim(clock(at));
	const msg = entry.message;
	if (entry.type !== "message" || !msg) return;
	step.lastEvent = Math.max(step.lastEvent, at);
	step.lastQuiet = 0;
	if (msg.role === "assistant") {
		step.turns++;
		step.cost += msg.usage?.cost?.total ?? 0;
		for (const part of msg.content ?? []) {
			if (part.type !== "toolCall" || !part.name) continue;
			step.tools++;
			const arg = toolArg(part.name, part.arguments);
			if (part.name === "edit" || part.name === "write") {
				step.edits++;
				out(`  ${t} ${yellow(`✎ ${part.name}`)} ${arg}`);
			} else {
				out(`  ${t} → ${part.name} ${dim(arg)}`);
			}
		}
		if (msg.stopReason === "error") {
			step.errors++;
			out(`  ${t} ${red(`✗ model error: ${oneLine(msg.errorMessage ?? "unknown", 160)}`)}`);
		} else if (msg.stopReason === "stop") {
			out(`  ${t} ${green("✓ reply")} ${dim(lastLine(entry))}`);
		}
	} else if (msg.role === "toolResult" && msg.isError) {
		out(`  ${t}   ${dim(`⚠ ${msg.toolName ?? "tool"}: ${lastLine(entry)}`)}`);
	}
}

function drain(step: Step, runDir: string, plan: Plan): void {
	step.file ??= findSession(runDir, plan, step.key, step.startedAt - 60_000);
	if (!step.file) return;
	let size: number;
	try {
		size = statSync(step.file).size;
	} catch {
		return;
	}
	if (size <= step.offset) return;
	const fd = openSync(step.file, "r");
	const buf = Buffer.alloc(size - step.offset);
	readSync(fd, buf, 0, buf.length, step.offset);
	closeSync(fd);
	step.offset = size;
	const lines = (step.partial + buf.toString("utf8")).split("\n");
	step.partial = lines.pop() ?? "";
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			show(step, JSON.parse(line) as Entry);
		} catch {
			// Not JSON; skip it.
		}
	}
}

function main(): void {
	const args = process.argv.slice(2);
	const once = args.includes("--once");
	const runDir = pickRun(args.find((a) => !a.startsWith("--")));
	let plan: Plan;
	try {
		plan = JSON.parse(readFileSync(join(runDir, "plan.json"), "utf8")) as Plan;
	} catch {
		console.error(`no plan.json in ${runDir}`);
		process.exit(1);
	}
	const total = plan.batches.length;
	const notes = plan.batches.reduce((n, b) => n + b.notes.length, 0);
	out(bold(`dream ${plan.runId}`));
	out(dim(`${plan.model ?? "session model"} · thinking ${plan.thinking ?? "session level"} · ${total} batches · ${notes} notes since ${new Date(plan.since).toLocaleString("sv-SE").slice(0, 16)}`));
	out(dim(`run dir: ${runDir}`));

	let seen = 0;
	let current: Step | undefined;
	const steps: Step[] = [];
	let firstAt: number | undefined;

	const tick = (): boolean => {
		let status: string[] = [];
		try {
			status = readFileSync(join(runDir, "status.log"), "utf8").split("\n").filter(Boolean);
		} catch {
			// The runner has not written its first line yet.
		}
		for (const line of status.slice(seen)) {
			seen++;
			const m = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (.*)$/.exec(line);
			if (!m) continue;
			const at = new Date(m[1].replace(" ", "T")).getTime();
			firstAt ??= at;
			const t = dim(m[1].slice(11));
			const start = /^(batch \S+|consolidate) start$/.exec(m[2]);
			const exit = /^(batch \S+|consolidate) exit (\d+)$/.exec(m[2]);
			if (start) {
				current = { key: start[1], startedAt: at, offset: 0, partial: "", turns: 0, cost: 0, tools: 0, edits: 0, errors: 0, lastEvent: at, lastQuiet: 0 };
				steps.push(current);
				const batch = plan.batches.find((b) => `batch ${b.id}` === start[1]);
				const what = batch ? `${batch.notes.length} notes · ${oneLine(batch.topics.join(", "), 80)}` : "merge duplicates, fix contradictions, write the report";
				out(`${t} ${bold(`▶ ${batch ? `${start[1]}/${String(total).padStart(2, "0")}` : start[1]}`)} ${dim(what)}`);
			} else if (exit && current) {
				drain(current, runDir, plan);
				const stats = `${duration(at - current.startedAt)} · ${current.turns} turns · ${current.tools} tool calls · ${current.edits} edits · ${money(current.cost)}`;
				if (exit[2] === "0") out(`${t} ${green(`✓ ${exit[1]}`)} ${dim(stats)}`);
				else {
					out(`${t} ${red(`✗ ${exit[1]} exit ${exit[2]}`)} ${dim(stats)}`);
					const id = exit[1] === "consolidate" ? "consolidate" : exit[1].slice(6);
					try {
						const log = readFileSync(join(runDir, "logs", `${id}.log`), "utf8").trim().split("\n").slice(-3);
						for (const l of log) out(`    ${red(oneLine(l, 160))}`);
					} catch {
						// No log.
					}
				}
				current = undefined;
			} else if (/^(commit |snapshot failed|diff: |no vault changes)/.test(m[2])) {
				out(`${t} ${dim(m[2])}`);
			} else if (m[2] === "end") {
				const cost = steps.reduce((n, s) => n + s.cost, 0);
				const errors = steps.reduce((n, s) => n + s.errors, 0);
				out(`${t} ${bold("■ end")} ${dim(`${duration(at - (firstAt ?? at))} · ${money(cost)} · ${errors} model errors`)}`);
				const report = join(plan.vault, plan.report);
				if (existsSync(report)) out(green(`report: ${report}`));
				else {
					out(red(`no report at ${report}`));
					process.exitCode = 1;
				}
				return false;
			}
		}
		if (current) {
			drain(current, runDir, plan);
			const quiet = Date.now() - current.lastEvent;
			if (!once && quiet >= QUIET_MS && Date.now() - current.lastQuiet >= QUIET_MS) {
				current.lastQuiet = Date.now();
				const what = current.file ? "no new tool call or reply; the model is working" : "no session file yet";
				out(dim(`  ${clock(Date.now())} … ${duration(quiet)} with ${what}`));
			}
		}
		if (!runnerAlive(runDir)) {
			out(red(`runner is not running and the run has no "end" line: it stopped early (terminated, crash, or reboot)`));
			process.exitCode = 1;
			return false;
		}
		if (once) {
			out(dim(current ? `running: ${current.key}, last event ${duration(Date.now() - current.lastEvent)} ago` : "running: between steps"));
			return false;
		}
		return true;
	};

	if (!tick()) return;
	const timer = setInterval(() => {
		if (!tick()) clearInterval(timer);
	}, POLL_MS);
}

main();
