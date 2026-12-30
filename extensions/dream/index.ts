/**
 * Dream Extension
 *
 * Schedules the `dream` skill (thiagowfx/skills): a weekly consolidation pass over an
 * Obsidian agent journal. On session start it checks whether a dream is due. When it is,
 * it starts a detached runner that runs the skill headless, one `pi -p` per batch of
 * session notes and then one consolidate run that writes the dream report. The runner
 * outlives this session; `caffeinate -i` keeps the Mac awake while it runs.
 *
 * - Due: Friday to Sunday when no dream ran since the most recent Friday, or any day when
 *   the last dream is more than MAX_GAP_DAYS old.
 * - The newest `<agents>/reports/<YYYY-MM>/<YYYY-MM-DD HHMM> - dream.md` marks the last run.
 *   With no report yet nothing starts automatically; `/dream-run` starts the first one.
 * - Config: `~/.pi/agent/dream/config.json`, e.g. `{"vault": "~/Documents/Notes",
 *   "agentsDir": "journal", "model": "provider/id", "thinking": "high"}`. `vault` and
 *   `agentsDir` are required; without them the extension stays inactive. A config file
 *   that exists but is broken (invalid JSON, missing keys, an unknown thinking level, or
 *   paths that do not exist) warns on session start and in every `/dream` command.
 *   Without `model`, runs use the model of the session that starts them. `thinking`
 *   defaults to that session's thinking level.
 * - Run state (plan, batches, logs, lock) lives under `~/.pi/agent/dream/`, not in the vault.
 * - Git: when the vault is the top of a git repo, the runner commits a snapshot before the
 *   run and the changes after each step, and writes the run's range to `git-range` in the
 *   run dir. Without git or a repo, the run does no git.
 * - A run that stops before writing "end" is unfinished: the next `/dream-run` resumes it
 *   instead of planning a new one. The runner skips batches with "exit 0" in status.log.
 * - Sandbox: a run cannot start from a sandboxed session. The runner would inherit the
 *   Seatbelt profile but not the session proxy, so every model call would fail. The
 *   justfile starts runs unsandboxed (PI_SIMPLE_SANDBOX=0).
 *
 * Commands: `/dream` (status), `/dream-plan` (batches, no run), `/dream-run` (start or resume).
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATE_DIR = join(homedir(), ".pi", "agent", "dream");
const CONFIG_FILE = join(STATE_DIR, "config.json");
const LOCK_FILE = join(STATE_DIR, "lock");
const RUNS_DIR = join(STATE_DIR, "runs");
const CHILD_ENV = "PI_DREAM_CHILD";
const STATUS_KEY = "dream";
const CAFFEINATE = "/usr/bin/caffeinate";

// Date.getDay(): 0 is Sunday, 5 is Friday.
const DREAM_DAYS = new Set([5, 6, 0]);
const FRIDAY = 5;
const MAX_GAP_DAYS = 9;
const FIRST_WINDOW_DAYS = 7;
// A failed run writes no report, so the gate stays open; wait before the next automatic try.
const RETRY_AFTER_MS = 12 * 60 * 60 * 1000;
// A runner that holds the lock longer than this is gone (crash, reboot); the lock is stale.
const STALE_LOCK_MS = 24 * 60 * 60 * 1000;
// The lock is empty between its creation and the spawn.
const STARTING_LOCK_MS = 60 * 1000;
// Session-note bytes per batch, so one headless run fits its context.
const BATCH_BYTES = 80_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const REPORT_NAME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2})(\d{2}) - dream\.md$/;
const RUN_ID = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})$/;
const NO_TOPIC = "(no topic)";
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

// Child pi processes must not inherit the herdr pane: the runner outlives it.
const DROPPED_ENV = /^HC_/;
// A sandboxed session publishes its own loopback proxy into process.env. The proxy dies with
// that session, but the runner outlives it, so its pi processes must start their own.
const SESSION_PROXY_ENV = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"http_proxy",
	"https_proxy",
	"NO_PROXY",
	"no_proxy",
	"ALL_PROXY",
	"all_proxy",
	"PI_SANDBOX_PROXY_TOKEN",
	"PI_SANDBOX_SOCKS_PORT",
];
// Set by the sandbox; the session's opt-out must not carry over to a run that outlives it.
const SESSION_SANDBOX_ENV = ["PI_SANDBOX_PROXY", "PI_SANDBOX_OPT_OUT"];
// The session also writes a CA bundle under the temp dir and deletes it on exit.
const SESSION_CA_ENV = ["NODE_EXTRA_CA_CERTS", "GIT_SSL_CAINFO", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"];

const RUNNER = `#!/bin/sh
# Dream runner, written by the pi dream extension: one headless pi run per batch, then consolidate.
set -u
run_dir=$1
lock=$2
trap 'rm -f "$lock"' EXIT
trap 'rm -f "$lock"; exit 1' INT TERM HUP
pi=\${PI_DREAM_PI:-pi}
# Model ids hold no spaces; $opts is split on purpose.
opts=""
[ -n "\${PI_DREAM_MODEL:-}" ] && opts="--model $PI_DREAM_MODEL"
[ -n "\${PI_DREAM_THINKING:-}" ] && opts="$opts --thinking $PI_DREAM_THINKING"
run_id=$(basename "$run_dir")
mkdir -p "$run_dir/logs" "$run_dir/sessions"
log() { printf '%s %s\\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$run_dir/status.log"; }
# The runner starts in the vault. Commit only to the vault's own repo, never to an outer one.
use_git=0
[ "$(git rev-parse --show-toplevel 2>/dev/null)" -ef . ] && use_git=1
# A step that changed nothing makes no commit.
commit() {
  git add -A || return 1
  git diff --cached --quiet && return 0
  git commit -q -m "dream $run_id: $1" || return 1
  log "commit $(git rev-parse --short HEAD) $1:$(git diff --shortstat HEAD~1 HEAD 2>/dev/null)"
}
# git-range is "<snapshot>..<last step>".
record() {
  [ "$use_git" = 1 ] || return 0
  commit "$1" || log "commit failed: $1, see runner.log"
  printf '%s..%s\\n' "$base" "$(git rev-parse --short HEAD)" > "$run_dir/git-range"
}
log "start"
if [ "$use_git" = 1 ]; then
  # A dream overwrites notes, so it does not run without the snapshot.
  if ! git symbolic-ref -q HEAD >/dev/null || [ -e "$(git rev-parse --git-path MERGE_HEAD)" ] || ! commit snapshot; then
    log "snapshot failed (detached HEAD, merge, or commit error), see runner.log"
    exit 1
  fi
  # A resumed run keeps the base of its first attempt.
  if [ -s "$run_dir/git-range" ]; then base=$(cut -d. -f1 "$run_dir/git-range"); else base=$(git rev-parse --short HEAD); fi
fi
for batch in "$run_dir"/batches/*.txt; do
  id=$(basename "$batch" .txt)
  # A resumed run skips the batches a previous attempt finished.
  if grep -q "batch $id exit 0" "$run_dir/status.log" 2>/dev/null; then
    log "batch $id skip (done)"
    continue
  fi
  log "batch $id start"
  # The lock can be deleted while this runner lives (a sandboxed session cannot signal
  # the runner to check it). Rewrite it with this script's pid at each batch boundary.
  [ -s "$lock" ] || printf '%s\n' $$ > "$lock"
  "$pi" -p $opts --session-dir "$run_dir/sessions" --name "dream $run_id batch $id" "/skill:dream batch $run_dir $id" > "$run_dir/logs/$id.log" 2>&1
  log "batch $id exit $?"
  record "batch $id"
done
log "consolidate start"
"$pi" -p $opts --session-dir "$run_dir/sessions" --name "dream $run_id consolidate" "/skill:dream consolidate $run_dir" > "$run_dir/logs/consolidate.log" 2>&1
log "consolidate exit $?"
record consolidate
if [ "$use_git" = 1 ]; then
  range=$(cat "$run_dir/git-range")
  if git diff --quiet "$range"; then log "no vault changes"; else log "diff: git -C '$(pwd)' diff $range"; fi
fi
log "end"
`;

interface Config {
	vault: string;
	/** Journal directory inside the vault, e.g. "98 agents". */
	agentsDir: string;
	/** `provider/id`; unset means the model of the session that starts the run. */
	model?: string;
	/** Unset means the thinking level of the session that starts the run. */
	thinking?: string;
}

interface Model {
	model?: string;
	thinking?: string;
}

interface Group {
	topic: string;
	notes: string[];
	bytes: number;
}

interface Batch {
	id: string;
	topics: string[];
	notes: string[];
}

interface Plan {
	runId: string;
	vault: string;
	agentsDir: string;
	since: string;
	report: string;
	model?: string;
	thinking?: string;
	batches: Batch[];
}

interface Gate {
	due: boolean;
	reason: string;
	next?: Date;
}

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hhmm = (d: Date) => `${pad(d.getHours())}${pad(d.getMinutes())}`;
const stamp = (d: Date) => `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

function readdir(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

function loadConfig(): { cfg?: Config; error?: string } {
	let text: string;
	try {
		text = readFileSync(CONFIG_FILE, "utf8");
	} catch {
		// No config file: the extension stays inactive and silent.
		return {};
	}
	let raw: Partial<Config>;
	try {
		raw = JSON.parse(text) as Partial<Config>;
	} catch {
		return { error: `${CONFIG_FILE} is not valid JSON` };
	}
	if (typeof raw.vault !== "string" || !raw.vault) return { error: `${CONFIG_FILE} needs "vault": "<path to the vault>"` };
	if (typeof raw.agentsDir !== "string" || !raw.agentsDir) return { error: `${CONFIG_FILE} needs "agentsDir": "<journal dir>"` };
	if (raw.thinking !== undefined && (typeof raw.thinking !== "string" || !THINKING_LEVELS.has(raw.thinking)))
		return { error: `${CONFIG_FILE}: "thinking" must be one of ${[...THINKING_LEVELS].join(", ")}` };
	const vault = raw.vault.replace(/^~(?=\/|$)/, homedir());
	if (!existsSync(vault)) return { error: `${CONFIG_FILE}: vault ${vault} does not exist` };
	if (!existsSync(join(vault, raw.agentsDir))) return { error: `${CONFIG_FILE}: ${join(vault, raw.agentsDir)} does not exist` };
	return {
		cfg: {
			vault,
			agentsDir: raw.agentsDir,
			model: typeof raw.model === "string" && raw.model ? raw.model : undefined,
			thinking: raw.thinking,
		},
	};
}

function lastDream(cfg: Config): Date | undefined {
	const reports = join(cfg.vault, cfg.agentsDir, "reports");
	let newest: Date | undefined;
	for (const month of readdir(reports)) {
		for (const name of readdir(join(reports, month))) {
			const m = REPORT_NAME.exec(name);
			if (!m) continue;
			const date = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
			if (!newest || date > newest) newest = date;
		}
	}
	return newest;
}

function lastAttempt(): { id: string; at: Date } | undefined {
	let newest: { id: string; at: Date } | undefined;
	for (const id of readdir(RUNS_DIR)) {
		const m = RUN_ID.exec(id);
		if (!m) continue;
		const at = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
		if (!newest || at > newest.at) newest = { id, at };
	}
	return newest;
}

/** Newest run that stopped before writing "end", with its plan; undefined when there is none. */
function unfinishedRun(): { runDir: string; plan: Plan; done: number } | undefined {
	const last = lastAttempt();
	if (!last) return undefined;
	const runDir = join(RUNS_DIR, last.id);
	let plan: Plan;
	try {
		plan = JSON.parse(readFileSync(join(runDir, "plan.json"), "utf8")) as Plan;
	} catch {
		return undefined;
	}
	let status = "";
	try {
		status = readFileSync(join(runDir, "status.log"), "utf8");
	} catch {
		// The runner died before its first line; the whole run is pending.
	}
	if (/^.* end$/m.test(status)) return undefined;
	const done = (status.match(/^.* batch \S+ exit 0$/gm) ?? []).length;
	return { runDir, plan, done };
}

/** PID of the running runner, or 0 while a session is starting one; undefined when idle. */
function runningPid(): number | undefined {
	let text: string;
	let age: number;
	try {
		text = readFileSync(LOCK_FILE, "utf8").trim();
		age = Date.now() - statSync(LOCK_FILE).mtimeMs;
	} catch {
		return undefined;
	}
	if (!text && age < STARTING_LOCK_MS) return 0;
	const pid = Number.parseInt(text, 10);
	if (pid > 0 && age < STALE_LOCK_MS) {
		try {
			process.kill(pid, 0);
			return pid;
		} catch (error) {
			// EPERM: the runner is alive but this sandbox cannot signal it. Only ESRCH means dead.
			if ((error as { code?: string }).code === "EPERM") return pid;
			// The runner died without removing its lock.
		}
	}
	try {
		unlinkSync(LOCK_FILE);
	} catch {
		// Another session removed it first.
	}
	return undefined;
}

function startOfDay(d: Date): Date {
	const day = new Date(d);
	day.setHours(0, 0, 0, 0);
	return day;
}

function mostRecentFriday(d: Date): Date {
	const day = startOfDay(d);
	day.setDate(day.getDate() - ((day.getDay() - FRIDAY + 7) % 7));
	return day;
}

function gate(now: Date, last: Date | undefined): Gate {
	if (!last) return { due: false, reason: "no dream yet; start the first one with /dream-run" };
	const gapDays = Math.floor((now.getTime() - last.getTime()) / DAY_MS);
	if (gapDays > MAX_GAP_DAYS) return { due: true, reason: `last dream ${gapDays} days ago` };
	const friday = mostRecentFriday(now);
	if (DREAM_DAYS.has(now.getDay()) && last < friday) return { due: true, reason: "weekly dream" };
	const nextFriday = new Date(friday);
	nextFriday.setDate(nextFriday.getDate() + 7);
	const gapLimit = new Date(last.getTime() + (MAX_GAP_DAYS + 1) * DAY_MS);
	return { due: false, reason: "not due", next: nextFriday < gapLimit ? nextFriday : gapLimit };
}

function topicOf(path: string): string {
	let head: string;
	try {
		head = readFileSync(path, "utf8").slice(0, 4096);
	} catch {
		return NO_TOPIC;
	}
	const fm = /^---\n([\s\S]*?)\n---/.exec(head);
	const line = fm?.[1].split("\n").find((l) => /^topic:/.test(l));
	const link = line ? /\[\[([^\]|#]+)/.exec(line) : null;
	return link ? link[1].trim() : NO_TOPIC;
}

function sessionNotes(cfg: Config, since: Date): { path: string; bytes: number }[] {
	const sessions = join(cfg.vault, cfg.agentsDir, "sessions");
	const notes: { path: string; bytes: number }[] = [];
	for (const month of readdir(sessions)) {
		for (const name of readdir(join(sessions, month))) {
			if (!name.endsWith(".md")) continue;
			const rel = join(cfg.agentsDir, "sessions", month, name);
			try {
				const st = statSync(join(cfg.vault, rel));
				if (st.isFile() && st.mtimeMs > since.getTime()) notes.push({ path: rel, bytes: st.size });
			} catch {
				// Removed while listing.
			}
		}
	}
	return notes.sort((a, b) => a.path.localeCompare(b.path));
}

function windowStart(cfg: Config, now: Date): Date {
	return lastDream(cfg) ?? new Date(now.getTime() - FIRST_WINDOW_DAYS * DAY_MS);
}

function makePlan(cfg: Config, now: Date, model: Model = {}): Plan {
	const since = windowStart(cfg, now);
	const groups = new Map<string, Group>();
	for (const note of sessionNotes(cfg, since)) {
		const topic = topicOf(join(cfg.vault, note.path));
		const group = groups.get(topic) ?? { topic, notes: [], bytes: 0 };
		group.notes.push(note.path);
		group.bytes += note.bytes;
		groups.set(topic, group);
	}

	// Keep a topic in one batch; a topic larger than BATCH_BYTES gets a batch of its own.
	const batches: Batch[] = [];
	let current: (Batch & { bytes: number }) | undefined;
	for (const group of [...groups.values()].sort((a, b) => a.topic.localeCompare(b.topic))) {
		if (!current || current.bytes + group.bytes > BATCH_BYTES) {
			current = { id: pad(batches.length + 1), topics: [], notes: [], bytes: 0 };
			batches.push(current);
		}
		current.topics.push(group.topic);
		current.notes.push(...group.notes);
		current.bytes += group.bytes;
	}

	const runId = `${ymd(now)}-${hhmm(now)}`;
	return {
		runId,
		vault: cfg.vault,
		agentsDir: cfg.agentsDir,
		since: since.toISOString(),
		report: join(cfg.agentsDir, "reports", ymd(now).slice(0, 7), `${ymd(now)} ${hhmm(now)} - dream.md`),
		...model,
		batches: batches.map(({ id, topics, notes }) => ({ id, topics, notes })),
	};
}

function summarize(plan: Plan): string {
	const notes = plan.batches.reduce((n, b) => n + b.notes.length, 0);
	const topics = plan.batches.reduce((n, b) => n + b.topics.length, 0);
	return `${plural(notes, "session note")}, ${plural(topics, "topic")}, ${plural(plan.batches.length, "batch", "batches")} (since ${stamp(new Date(plan.since))})`;
}

function childEnv(model: Model): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!DROPPED_ENV.test(key)) env[key] = value;
	}
	if (process.env.PI_SANDBOX_PROXY === "1") for (const key of SESSION_PROXY_ENV) delete env[key];
	for (const key of SESSION_SANDBOX_ENV) delete env[key];
	const tmp = tmpdir();
	for (const key of SESSION_CA_ENV) if (env[key]?.startsWith(tmp)) delete env[key];
	// The sandbox's git ssh helper tunnels through the session proxy, which dies with it.
	if (env.GIT_SSH_COMMAND?.includes("deadbolt")) delete env.GIT_SSH_COMMAND;
	env[CHILD_ENV] = "1";
	if (model.model) env.PI_DREAM_MODEL = model.model;
	if (model.thinking) env.PI_DREAM_THINKING = model.thinking;
	return env;
}

// The Seatbelt canary is the ground truth for "inside the deadbolt sandbox": it is
// readable only outside it, while the sandbox's env markers can leak outside.
function insideSandbox(): boolean {
	try {
		readFileSync(join(homedir(), ".pi", "agent", "simple-sandbox", "seatbelt-canary"));
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Starts a run; returns a one-line outcome. */
function startRun(cfg: Config, now: Date, model: Model): string {
	mkdirSync(RUNS_DIR, { recursive: true });
	if (runningPid() !== undefined) return "a dream is already running";
	// A runner spawned inside the deadbolt sandbox inherits the Seatbelt profile but not
	// the session's proxy, so every model call it makes fails.
	if (insideSandbox()) return "cannot start from a sandboxed session; run `just dream-run` from a terminal";
	let lock: number;
	try {
		lock = openSync(LOCK_FILE, "wx");
	} catch {
		return "a dream is already running";
	}
	closeSync(lock);

	const resume = unfinishedRun();
	let plan: Plan;
	let runDir: string;
	if (resume) {
		({ plan, runDir } = resume);
		plan.model = model.model;
		plan.thinking = model.thinking;
		writeFileSync(join(runDir, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
	} else {
		plan = makePlan(cfg, now, model);
		if (plan.batches.length === 0) {
			unlinkSync(LOCK_FILE);
			return `nothing to dream: no session notes since ${stamp(new Date(plan.since))}`;
		}
		runDir = join(RUNS_DIR, plan.runId);
		mkdirSync(join(runDir, "batches"), { recursive: true });
		writeFileSync(join(runDir, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
		for (const batch of plan.batches) writeFileSync(join(runDir, "batches", `${batch.id}.txt`), `${batch.notes.join("\n")}\n`);
	}
	const runner = join(runDir, "run.sh");
	writeFileSync(runner, RUNNER, { mode: 0o755 });

	const out = openSync(join(runDir, "runner.log"), "a");
	try {
		const caffeinate = existsSync(CAFFEINATE);
		const command = caffeinate ? CAFFEINATE : "/bin/sh";
		const args = [...(caffeinate ? ["-i", "/bin/sh"] : []), runner, runDir, LOCK_FILE];
		const child = spawn(command, args, { cwd: cfg.vault, detached: true, stdio: ["ignore", out, out], env: childEnv(model) });
		child.unref();
		writeFileSync(LOCK_FILE, `${child.pid ?? ""}\n`);
	} catch (error) {
		unlinkSync(LOCK_FILE);
		return `dream failed to start: ${error instanceof Error ? error.message : String(error)}`;
	} finally {
		closeSync(out);
	}
	const log = join(runDir, "status.log");
	return resume
		? `dream resumed: ${plan.runId}, ${resume.done} of ${plural(plan.batches.length, "batch", "batches")} already done. Log: ${log}`
		: `dream started: ${summarize(plan)}. Log: ${log}`;
}

function lastStatusLine(runId: string): string | undefined {
	try {
		return readFileSync(join(RUNS_DIR, runId, "status.log"), "utf8").trimEnd().split("\n").pop();
	} catch {
		return undefined;
	}
}

/** Command that shows everything a run changed; undefined when the run did no git. */
function diffCommand(cfg: Config, runId: string): string | undefined {
	try {
		const range = readFileSync(join(RUNS_DIR, runId, "git-range"), "utf8").trim();
		return `git -C '${cfg.vault}' diff ${range}`;
	} catch {
		return undefined;
	}
}

function status(cfg: Config, now: Date): string {
	const last = lastDream(cfg);
	const pid = runningPid();
	const attempt = lastAttempt();
	const g = gate(now, last);
	const notes = sessionNotes(cfg, windowStart(cfg, now)).length;
	const lines = [
		`vault: ${cfg.vault}`,
		`last dream: ${last ? `${stamp(last)} (${Math.floor((now.getTime() - last.getTime()) / DAY_MS)} days ago)` : "none"}`,
		`window: ${plural(notes, "session note")} since ${stamp(windowStart(cfg, now))}`,
	];
	if (pid !== undefined) lines.push(`state: running${pid ? ` (pid ${pid})` : ""}${attempt ? `, ${lastStatusLine(attempt.id) ?? "starting"}` : ""}`);
	else if (g.due) lines.push(`state: due (${g.reason})`);
	else lines.push(`state: ${g.reason}${g.next ? `; next: ${stamp(g.next)}` : ""}`);
	const unfinished = pid === undefined ? unfinishedRun() : undefined;
	if (unfinished) lines.push(`unfinished: ${unfinished.plan.runId} (${unfinished.done} of ${plural(unfinished.plan.batches.length, "batch", "batches")} done); /dream-run resumes it`);
	if (attempt) lines.push(`last run dir: ${join(RUNS_DIR, attempt.id)}`);
	const diff = attempt && diffCommand(cfg, attempt.id);
	if (diff) lines.push(`last run diff: ${diff}`);
	return lines.join("\n");
}

function updateStatus(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setStatus(STATUS_KEY, runningPid() !== undefined ? ctx.ui.theme.fg("dim", "dreaming") : undefined);
}

export default function (pi: ExtensionAPI) {
	// The runner's pi processes load this package too; they must not start dreams.
	if (process.env[CHILD_ENV] === "1" || process.env.PI_SUBAGENT_CHILD === "1") return;

	const modelFor = (cfg: Config, ctx: ExtensionContext): Model => ({
		model: cfg.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
		thinking: cfg.thinking ?? pi.getThinkingLevel(),
	});

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		const { cfg, error } = loadConfig();
		if (error) {
			ctx.ui.notify(`dream: ${error}`, "warning");
			return;
		}
		if (!cfg) return;
		const now = new Date();
		const g = gate(now, lastDream(cfg));
		const attempt = lastAttempt();
		const retrying = attempt && now.getTime() - attempt.at.getTime() < RETRY_AFTER_MS;
		if (g.due && !retrying && runningPid() === undefined) ctx.ui.notify(`${startRun(cfg, now, modelFor(cfg, ctx))} (${g.reason})`, "info");
		updateStatus(ctx);
	});

	pi.on("agent_settled", async (_event, ctx) => updateStatus(ctx));

	const withConfig =
		(run: (cfg: Config, now: Date, ctx: ExtensionContext) => string) =>
		async (_args: string, ctx: ExtensionContext) => {
			const { cfg, error } = loadConfig();
			const [text, level] = cfg
				? [run(cfg, new Date(), ctx), "info" as const]
				: [
						`dream is inactive: ${error ?? `create ${CONFIG_FILE} with {"vault": "<path>", "agentsDir": "<journal dir>"}`}`,
						"warning" as const,
					];
			// notify is a no-op in print mode (`pi -p /dream`, the Justfile recipes); pi routes stdout to stderr there.
			if (ctx.hasUI) ctx.ui.notify(text, level);
			else console.error(text);
			updateStatus(ctx);
		};

	pi.registerCommand("dream", {
		description: "Weekly vault consolidation: show status (last dream, window, due or not)",
		handler: withConfig((cfg, now) => status(cfg, now)),
	});

	pi.registerCommand("dream-plan", {
		description: "Show the batches the next dream would run, without starting it",
		handler: withConfig((cfg, now) => {
			const plan = makePlan(cfg, now);
			const rows = plan.batches.map((b) => `${b.id}: ${plural(b.notes.length, "note")} · ${b.topics.join(", ")}`);
			return [summarize(plan), ...rows].join("\n");
		}),
	});

	pi.registerCommand("dream-run", {
		description: "Start a dream now in the background (also starts the first one)",
		handler: withConfig((cfg, now, ctx) => startRun(cfg, now, modelFor(cfg, ctx))),
	});
}
