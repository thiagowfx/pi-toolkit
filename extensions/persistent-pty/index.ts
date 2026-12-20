/**
 * Persistent PTY Extension
 *
 * Tool `pty_session`: stateful interactive terminal sessions that survive
 * across turns. The built-in bash tool spawns a fresh shell per call, so cd,
 * exported variables, SSH connections, and REPLs vanish between calls; this
 * extension keeps them alive. Actions: send (creates the session if needed,
 * writes input, returns incremental output), read (unread or tail), list,
 * kill, kill_all. send and read take waitFor, a regex: the call blocks until
 * new output matches it, the session exits, or waitMs passes. One call
 * replaces a loop of polls.
 *
 * - Real PTY through a Python bridge (pty.openpty), so programs see a real
 *   terminal: job control, line editing, and interactive prompts work.
 * - ANSI query auto-replies: status report (ESC[5n), window size (ESC[18t),
 *   cursor position (ESC[6n), and DEC mode queries (ESC[?...$p) are answered
 *   in-stream and stripped from the output, so curses-style programs cannot
 *   deadlock waiting for a terminal reply.
 * - 15-minute idle auto-reaper per session, plus a capped ring buffer.
 * - Zero-orphan cleanup: the child runs in its own process group; teardown
 *   sends SIGTERM to the group (os.killpg), escalates to SIGKILL, and the
 *   bridge self-exits when pi dies. session_shutdown terminates all sessions.
 *
 * Forked from chenglong-liu/pi-toolkit (MIT, see LICENSE in this directory).
 * Dropped: the /toolkit command, module toggles, the usage tracker, and the
 * other five toolkit modules (loop guard, JIT context, edit/JSON guard,
 * awake guard, ask user). The session lifecycle, ANSI responder, and Python
 * bridge stay the same.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

const TOOL_NAME = "pty_session";
const STATUS_KEY = "pty";

const DEFAULT_MAX_BUFFER_BYTES = 512 * 1024;
const DEFAULT_WAIT_MS = 400;
const DEFAULT_WAIT_FOR_MS = 30_000;
// CSI and OSC sequences, so a waitFor regex matches the text a person sees.
const ANSI_RE = /\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const IDLE_TIMEOUT_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------------------
// ANSI query responder
// ---------------------------------------------------------------------------

const ESC_BYTE = 0x1b;
const CSI_BRACKET_BYTE = 0x5b;
const MAX_DEC_MODE_DIGITS = 10;
const MAX_QUERY_SEQUENCE_BYTES = MAX_DEC_MODE_DIGITS + 5;

class PtyQueryResponder {
	private readonly exactQueries: ReadonlyArray<readonly [Buffer, Buffer]>;
	private pending: Buffer = Buffer.alloc(0);

	constructor(rows = 24, cols = 80) {
		this.exactQueries = [
			[Buffer.from("\x1b[5n", "ascii"), Buffer.from("\x1b[0n", "ascii")],
			[Buffer.from("\x1b[18t", "ascii"), Buffer.from(`\x1b[8;${rows};${cols}t`, "ascii")],
			[Buffer.from("\x1b[6n", "ascii"), Buffer.from("\x1b[1;1R", "ascii")],
		];
	}

	process(chunk: Buffer): { output: Buffer; responses: Buffer } {
		const data = chunk;
		if (this.pending.length === 0 && !data.includes(ESC_BYTE)) {
			return { output: data, responses: Buffer.alloc(0) };
		}

		const outputBytes: number[] = [];
		const responseChunks: Buffer[] = [];
		const pendingBytes: number[] = [...this.pending];

		for (let i = 0; i < data.length; i++) {
			const byte = data[i]!;
			if (pendingBytes.length === 0 && byte !== ESC_BYTE) {
				outputBytes.push(byte);
				continue;
			}

			if (byte === ESC_BYTE) {
				if (pendingBytes.length > 0) {
					outputBytes.push(...pendingBytes);
					pendingBytes.length = 0;
				}
			}
			pendingBytes.push(byte);

			if (
				pendingBytes.length === 1 ||
				(pendingBytes.length === 2 && pendingBytes[1] === CSI_BRACKET_BYTE) ||
				(pendingBytes[1] === CSI_BRACKET_BYTE && !(byte >= 0x40 && byte <= 0x7e) && pendingBytes.length < MAX_QUERY_SEQUENCE_BYTES)
			) {
				continue;
			}

			const seq = Buffer.from(pendingBytes);
			let matched = false;
			for (const [query, response] of this.exactQueries) {
				if (seq.equals(query)) {
					responseChunks.push(response);
					matched = true;
					break;
				}
			}

			if (!matched) {
				const seqStr = seq.toString("latin1");
				const mode = seqStr.slice(3, -2);
				if (seqStr.startsWith("\x1b[?") && seqStr.endsWith("$p") && mode.length > 0 && mode.length <= MAX_DEC_MODE_DIGITS && /^[0-9]+$/.test(mode)) {
					responseChunks.push(Buffer.from(`\x1b[?${mode};0$y`, "ascii"));
				} else {
					outputBytes.push(...pendingBytes);
				}
			}

			pendingBytes.length = 0;
		}

		this.pending = pendingBytes.length > 0 ? Buffer.from(pendingBytes) : Buffer.alloc(0);
		return { output: Buffer.from(outputBytes), responses: responseChunks.length > 0 ? Buffer.concat(responseChunks) : Buffer.alloc(0) };
	}

	flush(): Buffer {
		if (this.pending.length === 0) {
			return Buffer.alloc(0);
		}
		const tail = this.pending;
		this.pending = Buffer.alloc(0);
		return tail;
	}
}

// ---------------------------------------------------------------------------
// Python PTY bridge
// ---------------------------------------------------------------------------

const PYTHON_PTY_BRIDGE_SCRIPT = [
	"import os, pty, select, signal, subprocess, sys, termios",
	"ppid = os.getppid()",
	"primary, secondary = pty.openpty()",
	"attrs = termios.tcgetattr(secondary)",
	"attrs[1] = attrs[1] & ~termios.ONLCR",
	"attrs[3] = attrs[3] & ~termios.ECHO",
	"termios.tcsetattr(secondary, termios.TCSANOW, attrs)",
	"proc = subprocess.Popen(sys.argv[1:], stdin=secondary, stdout=secondary, stderr=secondary, close_fds=True, preexec_fn=os.setsid)",
	"child_pid = proc.pid",
	"os.close(secondary)",
	"def _sig(s, f): sys.exit(0)",
	"signal.signal(signal.SIGTERM, _sig)",
	"signal.signal(signal.SIGHUP, _sig)",
	"signal.signal(signal.SIGINT, _sig)",
	"stdin_fd = sys.stdin.fileno()",
	"stdout_fd = sys.stdout.fileno()",
	"_pending = bytearray()",
	"_Q_MAP = ((b'\\x1b[5n', b'\\x1b[0n'), (b'\\x1b[18t', b'\\x1b[8;24;80t'), (b'\\x1b[6n', b'\\x1b[1;1R'))",
	"def _scan_queries(data):",
	"    if not _pending and 0x1b not in data:",
	"        return data, b''",
	"    out = bytearray()",
	"    resp = bytearray()",
	"    for b in data:",
	"        if not _pending and b != 0x1b:",
	"            out.append(b)",
	"            continue",
	"        if b == 0x1b:",
	"            out += _pending",
	"            _pending.clear()",
	"        _pending.append(b)",
	"        if len(_pending) == 1 or bytes(_pending) == b'\\x1b[' or (_pending[1] == 0x5b and not (0x40 <= b <= 0x7e) and len(_pending) < 15):",
	"            continue",
	"        seq = bytes(_pending)",
	"        matched = False",
	"        for q, r in _Q_MAP:",
	"            if seq == q:",
	"                resp += r",
	"                matched = True",
	"                break",
	"        if not matched:",
	"            mode = seq[3:-2]",
	"            if seq.startswith(b'\\x1b[?') and seq.endswith(b'$p') and 0 < len(mode) <= 10 and mode.isdigit():",
	"                resp += b'\\x1b[?' + mode + b';0$y'",
	"            else:",
	"                out += _pending",
	"        _pending.clear()",
	"    return bytes(out), bytes(resp)",
	"try:",
	"    while True:",
	"        if os.getppid() != ppid:",
	"            break",
	"        r, _, _ = select.select([stdin_fd, primary], [], [], 0.05)",
	"        if primary in r:",
	"            try:",
	"                data = os.read(primary, 4096)",
	"            except OSError:",
	"                break",
	"            if not data:",
	"                break",
	"            out_bytes, resp_bytes = _scan_queries(data)",
	"            if resp_bytes:",
	"                try:",
	"                    os.write(primary, resp_bytes)",
	"                except OSError:",
	"                    pass",
	"            if out_bytes:",
	"                os.write(stdout_fd, out_bytes)",
	"        if stdin_fd in r:",
	"            try:",
	"                inp = os.read(stdin_fd, 4096)",
	"            except OSError:",
	"                break",
	"            if not inp:",
	"                break",
	"            os.write(primary, inp)",
	"        if proc.poll() is not None:",
	"            while True:",
	"                dr, _, _ = select.select([primary], [], [], 0)",
	"                if not dr:",
	"                    break",
	"                try:",
	"                    rem = os.read(primary, 4096)",
	"                    if not rem:",
	"                        break",
	"                    out_bytes, resp_bytes = _scan_queries(rem)",
	"                    if resp_bytes:",
	"                        try:",
	"                            os.write(primary, resp_bytes)",
	"                        except OSError:",
	"                            pass",
	"                    if out_bytes:",
	"                        os.write(stdout_fd, out_bytes)",
	"                except OSError:",
	"                    break",
	"            if _pending:",
	"                try:",
	"                    os.write(stdout_fd, bytes(_pending))",
	"                    _pending.clear()",
	"                except OSError:",
	"                    pass",
	"            break",
	"finally:",
	"    try:",
	"        os.close(primary)",
	"    except OSError:",
	"        pass",
	"    if proc.poll() is None:",
	"        try:",
	"            os.killpg(child_pid, signal.SIGTERM)",
	"        except OSError:",
	"            try:",
	"                proc.terminate()",
	"            except OSError:",
	"                pass",
	"        try:",
	"            proc.wait(timeout=0.2)",
	"        except Exception:",
	"            try:",
	"                os.killpg(child_pid, signal.SIGKILL)",
	"            except OSError:",
	"                try:",
	"                    proc.kill()",
	"                except OSError:",
	"                    pass",
].join("\n");

function resolveDefaultShell(): string {
	if (existsSync("/bin/zsh")) {
		return "/bin/zsh";
	}
	if (process.env.SHELL && existsSync(process.env.SHELL)) {
		return process.env.SHELL;
	}
	return "/bin/sh";
}

function buildInteractiveShellArgs(shellPath: string): string[] {
	if (shellPath.endsWith("zsh")) {
		return ["-f", "-i", "+Z", "-o", "nopromptsp", "-o", "nopromptcr"];
	}
	if (shellPath.endsWith("bash")) {
		return ["--norc", "--noprofile", "-i"];
	}
	return ["-i"];
}

function buildShellEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		PS1: "",
		PROMPT: "",
		PROMPT_EOL_MARK: "",
		TERM: "dumb",
		BASH_SILENCE_DEPRECATION_WARNING: "1",
	};
}

function canUsePythonPty(): boolean {
	if (process.platform === "win32") {
		return false;
	}
	return existsSync("/usr/bin/python3") || existsSync("/opt/homebrew/bin/python3") || existsSync("/usr/local/bin/python3");
}

// ---------------------------------------------------------------------------
// Session table rendering
// ---------------------------------------------------------------------------

export interface PtySessionInfo {
	id: string;
	pid: number | null;
	alive: boolean;
	cwd: string;
	shell: string;
	createdAt: string;
	totalBytes: number;
	bufferBytes: number;
	unreadBytes: number;
	lastReadOffset: number;
	exitCode: number | null;
}

interface PtyReadResult {
	id: string;
	output: string;
	totalBytes: number;
	alive: boolean;
	/** Set when the call had waitFor: true on a match, false on timeout, exit, or abort. */
	matched?: boolean;
}

function padRight(text: string, width: number): string {
	return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function formatSessionsTable(sessions: readonly PtySessionInfo[]): string {
	const rows = sessions.map((s) => ({
		id: s.id,
		pid: s.pid !== null ? String(s.pid) : "-",
		status: s.alive ? "ALIVE" : "EXITED",
		cwd: s.cwd,
		buffer: `${s.bufferBytes}B`,
		unread: `${s.unreadBytes}B`,
	}));

	const idWidth = Math.max(12, "ID".length, ...rows.map((r) => r.id.length)) + 2;
	const pidWidth = Math.max(8, "PID".length, ...rows.map((r) => r.pid.length)) + 2;
	const statusWidth = Math.max(8, "Status".length, ...rows.map((r) => r.status.length)) + 2;
	const cwdWidth = Math.max(24, "Cwd".length, ...rows.map((r) => r.cwd.length)) + 2;
	const bufferWidth = Math.max(10, "Buffer".length, ...rows.map((r) => r.buffer.length)) + 2;

	const header = `${padRight("ID", idWidth)}${padRight("PID", pidWidth)}${padRight("Status", statusWidth)}${padRight("Cwd", cwdWidth)}${padRight("Buffer", bufferWidth)}Unread`;
	const rule = "─".repeat(Math.max(86, header.length));
	const lines = [`Persistent PTY Sessions (${sessions.length})`, rule, header, rule];

	if (rows.length === 0) {
		lines.push("    (no persistent PTY sessions active)");
	} else {
		for (const row of rows) {
			lines.push(
				`${padRight(row.id, idWidth)}${padRight(row.pid, pidWidth)}${padRight(row.status, statusWidth)}${padRight(row.cwd, cwdWidth)}${padRight(row.buffer, bufferWidth)}${row.unread}`,
			);
		}
	}

	lines.push(rule);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Session manager
// ---------------------------------------------------------------------------

interface PtySession {
	id: string;
	cwd: string;
	shell: string;
	createdAt: string;
	process: ChildProcess;
	alive: boolean;
	exitCode: number | null;
	buffer: Buffer;
	totalBytes: number;
	lastReadOffset: number;
	idleTimer: ReturnType<typeof setTimeout> | null;
	queryResponder: PtyQueryResponder;
	/** Holds a multi-byte character split across two chunks. */
	decoder: StringDecoder;
	/** A trailing \r waits for the next chunk: it can be the first half of \r\n. */
	pendingCr: boolean;
	dataListeners: Set<() => void>;
	exitListeners: Set<() => void>;
}

class PersistentPtyManager {
	private readonly sessions = new Map<string, PtySession>();
	private readonly maxBufferBytes: number;
	private readonly usePty: boolean;
	private readonly defaultShell: string;
	private readonly defaultWaitMs: number;
	private readonly idleTimeoutMs: number;
	private exitListenerAttached = false;
	private readonly exitHandler = () => {
		this.killAll();
	};

	constructor() {
		this.maxBufferBytes = DEFAULT_MAX_BUFFER_BYTES;
		this.usePty = true;
		this.defaultShell = resolveDefaultShell();
		this.defaultWaitMs = DEFAULT_WAIT_MS;
		this.idleTimeoutMs = IDLE_TIMEOUT_MS;
	}

	private syncExitListener(): void {
		const hasAlive = Array.from(this.sessions.values()).some((s) => s.alive);
		if (hasAlive && !this.exitListenerAttached) {
			process.once("exit", this.exitHandler);
			this.exitListenerAttached = true;
		} else if (!hasAlive && this.exitListenerAttached) {
			process.removeListener("exit", this.exitHandler);
			this.exitListenerAttached = false;
		}
	}

	createOrGet(id: string, cwd: string, shell?: string): PtySessionInfo {
		const existing = this.sessions.get(id);
		if (existing?.alive) {
			this.refreshIdleTimer(existing);
			return this.toSessionInfo(existing);
		}
		if (existing) {
			this.clearIdleTimer(existing);
			this.sessions.delete(id);
		}

		const resolvedCwd = existsSync(resolve(cwd)) ? resolve(cwd) : process.cwd();
		const targetShell = shell && shell.trim().length > 0 ? shell.trim() : this.defaultShell;
		const shellArgs = buildInteractiveShellArgs(targetShell);
		const env = buildShellEnv();

		let child: ChildProcess;
		if (this.usePty && canUsePythonPty()) {
			child = spawn("python3", ["-u", "-c", PYTHON_PTY_BRIDGE_SCRIPT, targetShell, ...shellArgs], {
				cwd: resolvedCwd,
				env,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} else {
			child = spawn(targetShell, shellArgs, {
				cwd: resolvedCwd,
				env,
				stdio: ["pipe", "pipe", "pipe"],
			});
		}

		const session: PtySession = {
			id,
			cwd: resolvedCwd,
			shell: targetShell,
			createdAt: new Date().toISOString(),
			process: child,
			alive: true,
			exitCode: null,
			buffer: Buffer.alloc(0),
			totalBytes: 0,
			lastReadOffset: 0,
			idleTimer: null,
			queryResponder: new PtyQueryResponder(),
			decoder: new StringDecoder("utf8"),
			pendingCr: false,
			dataListeners: new Set(),
			exitListeners: new Set(),
		};

		const appendCleanedBuffer = (cleanedBuf: Buffer, end = false) => {
			let text = (session.pendingCr ? "\r" : "") + (end ? session.decoder.end(cleanedBuf) : session.decoder.write(cleanedBuf));
			session.pendingCr = !end && text.endsWith("\r");
			if (session.pendingCr) text = text.slice(0, -1);
			const normalized = Buffer.from(text.replace(/\r\n/g, "\n"), "utf-8");
			if (normalized.length === 0) {
				return;
			}

			session.totalBytes += normalized.length;
			const combined = Buffer.concat([session.buffer, normalized]);
			if (combined.length > this.maxBufferBytes) {
				const overflow = combined.length - this.maxBufferBytes;
				session.buffer = Buffer.from(combined.subarray(overflow));
			} else {
				session.buffer = combined;
			}

			const bufferStartOffset = session.totalBytes - session.buffer.length;
			if (session.lastReadOffset < bufferStartOffset) {
				session.lastReadOffset = bufferStartOffset;
			}

			for (const listener of session.dataListeners) {
				listener();
			}
		};

		const handleData = (chunk: Buffer | string) => {
			const rawBuf = typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk;
			const { output: cleanedBuf, responses } = session.queryResponder.process(rawBuf);
			if (responses.length > 0 && session.alive && session.process.stdin && !session.process.stdin.destroyed) {
				try {
					session.process.stdin.write(responses);
				} catch {
					// Ignore write errors if child stdin is already closed.
				}
			}
			appendCleanedBuffer(cleanedBuf);
		};

		child.stdout?.on("data", handleData);
		child.stderr?.on("data", handleData);

		child.on("error", () => {
			session.alive = false;
			this.clearIdleTimer(session);
			this.syncExitListener();
			for (const listener of session.exitListeners) {
				listener();
			}
		});

		child.on("exit", (code: number | null) => {
			const tail = session.queryResponder.flush();
			appendCleanedBuffer(tail, true);
			session.alive = false;
			session.exitCode = code;
			this.clearIdleTimer(session);
			this.syncExitListener();
			for (const listener of session.exitListeners) {
				listener();
			}
		});

		this.sessions.set(id, session);
		this.syncExitListener();
		this.refreshIdleTimer(session);
		return this.toSessionInfo(session);
	}

	async send(id: string, input: string, waitMs?: number, raw = false, waitFor?: RegExp, signal?: AbortSignal): Promise<PtyReadResult> {
		const session = this.sessions.get(id);
		if (!session) {
			throw new Error(`PTY session "${id}" does not exist.`);
		}

		this.refreshIdleTimer(session);
		const effectiveWaitMs = waitMs ?? this.defaultWaitMs;
		// The trailing newline is right for shell commands but corrupts single
		// keystrokes sent to a TUI (it arrives as an extra "\n" keypress).
		const payload = raw || input.endsWith("\n") ? input : `${input}\n`;
		// waitFor must not match output that was already there before this input.
		const sentAtOffset = session.totalBytes;

		if (session.alive && session.process.stdin && !session.process.stdin.destroyed) {
			session.process.stdin.write(payload);
		}

		if (waitFor) {
			const matched = await this.waitForMatch(session, waitFor, effectiveWaitMs, signal, sentAtOffset);
			return { ...this.read(id, "unread"), matched };
		}
		if (effectiveWaitMs > 0 && session.alive) {
			await this.waitForOutputOrSettle(session, effectiveWaitMs);
		}

		return this.read(id, "unread");
	}

	/** Waits for the unread output to match, then reads it like read("unread"). */
	async readWhenMatched(id: string, waitFor: RegExp, waitMs: number, maxBytes?: number, signal?: AbortSignal): Promise<PtyReadResult> {
		const session = this.sessions.get(id);
		if (!session) {
			throw new Error(`PTY session "${id}" does not exist.`);
		}
		const matched = await this.waitForMatch(session, waitFor, waitMs, signal, session.lastReadOffset);
		return { ...this.read(id, "unread", maxBytes), matched };
	}

	read(id: string, mode: "unread" | "tail" = "unread", maxBytes?: number): PtyReadResult {
		const session = this.sessions.get(id);
		if (!session) {
			throw new Error(`PTY session "${id}" does not exist.`);
		}

		this.refreshIdleTimer(session);
		if (mode === "tail") {
			const limit = maxBytes !== undefined && maxBytes > 0 ? Math.min(maxBytes, session.buffer.length) : session.buffer.length;
			const startIdx = session.buffer.length - limit;
			const output = session.buffer.subarray(startIdx).toString("utf-8");
			return {
				id: session.id,
				output,
				totalBytes: session.totalBytes,
				alive: session.alive,
			};
		}

		const unreadBytes = Math.max(0, session.totalBytes - session.lastReadOffset);
		const unreadStart = Math.max(0, session.buffer.length - unreadBytes);
		let slice = session.buffer.subarray(unreadStart);
		if (maxBytes !== undefined && maxBytes > 0 && slice.length > maxBytes) {
			slice = slice.subarray(slice.length - maxBytes);
		}
		session.lastReadOffset = session.totalBytes;

		return {
			id: session.id,
			output: slice.toString("utf-8"),
			totalBytes: session.totalBytes,
			alive: session.alive,
		};
	}

	list(): PtySessionInfo[] {
		const result: PtySessionInfo[] = [];
		for (const session of this.sessions.values()) {
			result.push(this.toSessionInfo(session));
		}
		return result;
	}

	kill(id: string): boolean {
		const session = this.sessions.get(id);
		if (!session) {
			return false;
		}

		session.alive = false;
		this.clearIdleTimer(session);
		if (session.process.stdin && !session.process.stdin.destroyed) {
			session.process.stdin.end();
		}
		if (!session.process.killed) {
			session.process.kill("SIGTERM");
		}
		this.sessions.delete(id);
		this.syncExitListener();
		return true;
	}

	killAll(): void {
		for (const id of Array.from(this.sessions.keys())) {
			this.kill(id);
		}
	}

	formatSessionsTable(): string {
		return formatSessionsTable(this.list());
	}

	private refreshIdleTimer(session: PtySession): void {
		this.clearIdleTimer(session);
		if (!session.alive || this.idleTimeoutMs <= 0) {
			return;
		}
		const timer = setTimeout(() => {
			this.kill(session.id);
		}, this.idleTimeoutMs);
		if (typeof timer === "object" && timer !== null && "unref" in timer) {
			(timer as { unref?: () => void }).unref?.();
		}
		session.idleTimer = timer;
	}

	private clearIdleTimer(session: PtySession): void {
		if (session.idleTimer !== null) {
			clearTimeout(session.idleTimer);
			session.idleTimer = null;
		}
	}

	private toSessionInfo(session: PtySession): PtySessionInfo {
		const unreadBytes = Math.max(0, session.totalBytes - session.lastReadOffset);
		return {
			id: session.id,
			pid: session.process.pid ?? null,
			alive: session.alive,
			cwd: session.cwd,
			shell: session.shell,
			createdAt: session.createdAt,
			totalBytes: session.totalBytes,
			bufferBytes: session.buffer.length,
			unreadBytes,
			lastReadOffset: session.lastReadOffset,
			exitCode: session.exitCode,
		};
	}

	/** Output from fromOffset on (clamped to the ring buffer), without ANSI escapes. */
	private textSince(session: PtySession, fromOffset: number): string {
		const bytes = Math.max(0, session.totalBytes - fromOffset);
		const start = Math.max(0, session.buffer.length - bytes);
		return session.buffer.subarray(start).toString("utf-8").replace(ANSI_RE, "");
	}

	private waitForMatch(session: PtySession, pattern: RegExp, waitMs: number, signal: AbortSignal | undefined, fromOffset: number): Promise<boolean> {
		return new Promise((resolvePromise) => {
			const test = () => {
				return pattern.test(this.textSince(session, fromOffset));
			};
			if (test()) return resolvePromise(true);
			if (!session.alive || signal?.aborted) return resolvePromise(false);

			let done = false;
			const finish = (matched: boolean) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				session.dataListeners.delete(onData);
				session.exitListeners.delete(onExit);
				signal?.removeEventListener("abort", onAbort);
				resolvePromise(matched);
			};
			const onData = () => {
				if (test()) finish(true);
			};
			const onExit = () => finish(test());
			const onAbort = () => finish(false);
			const timer = setTimeout(() => finish(false), waitMs);
			session.dataListeners.add(onData);
			session.exitListeners.add(onExit);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	private waitForOutputOrSettle(session: PtySession, waitMs: number): Promise<void> {
		return new Promise((resolvePromise) => {
			let settled = false;
			let settleTimer: ReturnType<typeof setTimeout> | null = null;
			const settleQuietMs = Math.min(80, Math.max(25, Math.floor(waitMs / 3)));

			const finish = () => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(maxTimer);
				if (settleTimer !== null) {
					clearTimeout(settleTimer);
				}
				session.dataListeners.delete(onData);
				session.exitListeners.delete(onExit);
				resolvePromise();
			};

			const onData = () => {
				if (settleTimer !== null) {
					clearTimeout(settleTimer);
				}
				settleTimer = setTimeout(finish, settleQuietMs);
			};

			const onExit = () => {
				if (settleTimer !== null) {
					clearTimeout(settleTimer);
				}
				settleTimer = setTimeout(finish, 15);
			};

			const maxTimer = setTimeout(finish, waitMs);
			session.dataListeners.add(onData);
			session.exitListeners.add(onExit);
		});
	}
}

// ---------------------------------------------------------------------------
// Extension wiring
// ---------------------------------------------------------------------------

const Params = Type.Object({
	action: Type.Union([Type.Literal("send"), Type.Literal("read"), Type.Literal("list"), Type.Literal("kill"), Type.Literal("kill_all")], {
		description: "Operation to perform on persistent PTY sessions",
	}),
	sessionId: Type.Optional(Type.String({ description: "Session identifier (default: 'default')" })),
	input: Type.Optional(Type.String({ description: "Command or input text to send when action is 'send'" })),
	raw: Type.Optional(
		Type.Boolean({
			description:
				"send: write input exactly as given; by default a newline is appended when missing. Use raw for single keystrokes into a TUI.",
		}),
	),
	mode: Type.Optional(
		Type.Union([Type.Literal("unread"), Type.Literal("tail")], { description: "Read mode when action is 'read' (default: 'unread')" }),
	),
	waitMs: Type.Optional(
		Type.Number({
			description:
				"send: milliseconds to wait for output to settle (default: 400). With waitFor: the maximum wait, for send and read (default: 30000).",
		}),
	),
	waitFor: Type.Optional(
		Type.String({
			description:
				"send/read: a JavaScript regex (multiline flag on, ANSI escapes stripped). The call blocks until new output matches it (send: output after the input; read: unread output), the session exits, or waitMs passes. Use it instead of repeated polls. The terminal echoes the input, so the pattern must not match the echoed command: for 'make; echo DONE' wait for '^DONE$'.",
		}),
	),
	maxBytes: Type.Optional(Type.Number({ description: "Optional maximum bytes to return when reading output" })),
});

type PtyParams = Static<typeof Params>;

export default function persistentPtyExtension(pi: ExtensionAPI): void {
	const manager = new PersistentPtyManager();

	const updateStatus = (ctx?: { ui?: { setStatus?: (key: string, text: string | undefined) => void } }) => {
		const count = manager.list().length;
		ctx?.ui?.setStatus?.(STATUS_KEY, count > 0 ? `PTY: ${count} active` : undefined);
	};

	pi.registerTool({
		name: TOOL_NAME,
		label: "Persistent PTY Session",
		description:
			"Interact with persistent interactive PTY shell/REPL/SSH/debugger/instrument sessions across turns (preserves cwd, env vars, and process state). Actions: 'send' (creates session if needed, writes command/input, and returns incremental output), 'read' (reads 'unread' or 'tail' output), 'list' (shows active PTY sessions table), 'kill' (terminates a session), or 'kill_all' (terminates all sessions).",
		promptSnippet: "Manage persistent interactive PTY shell/REPL/SSH/debugger sessions across turns",
		promptGuidelines: [
			"Prefer the bash tool for one-off commands. Use pty_session only when state must survive across calls: cd, exported variables, SSH, REPLs, interactive debuggers, or programs that need a real terminal.",
			"Sessions idle for 15 minutes are terminated automatically. Re-read with action 'read' instead of re-sending a command.",
			"send appends a newline when the input lacks one. For single keystrokes into a TUI (arrows, Escape, letters), pass raw: true so no newline is added.",
			"To wait for a slow program, make one call with waitFor (a regex for the prompt or the final line) and a waitMs budget. Do not poll with repeated empty sends or reads.",
		],
		parameters: Params,
		async execute(_toolCallId, params: PtyParams, signal, _onUpdate, ctx) {
			const action = params.action ?? "list";
			let waitFor: RegExp | undefined;
			if (typeof params.waitFor === "string" && params.waitFor.length > 0) {
				try {
					waitFor = new RegExp(params.waitFor, "m");
				} catch (error) {
					throw new Error(`Invalid waitFor regex: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			const waitForMs = typeof params.waitMs === "number" && params.waitMs >= 0 ? params.waitMs : DEFAULT_WAIT_FOR_MS;
			const header = (res: PtyReadResult) =>
				`[PTY ${res.id}] (alive=${res.alive}, total=${res.totalBytes}B${res.matched === undefined ? "" : `, waitFor=${res.matched ? "matched" : "not matched"}`})`;
			const sessionId = typeof params.sessionId === "string" && params.sessionId.trim().length > 0 ? params.sessionId.trim() : "default";

			if (action === "list") {
				updateStatus(ctx);
				return {
					content: [{ type: "text", text: manager.formatSessionsTable() }],
					details: { sessions: manager.list() },
				};
			}

			if (action === "kill") {
				const killed = manager.kill(sessionId);
				updateStatus(ctx);
				return {
					content: [
						{
							type: "text",
							text: killed ? `Terminated persistent PTY session "${sessionId}".` : `PTY session "${sessionId}" was not found.`,
						},
					],
					details: { sessionId, killed },
				};
			}

			if (action === "kill_all") {
				manager.killAll();
				updateStatus(ctx);
				return {
					content: [{ type: "text", text: "Terminated all persistent PTY sessions." }],
					details: { killedAll: true },
				};
			}

			if (action === "read") {
				const mode = params.mode === "tail" ? "tail" : "unread";
				const maxBytes = typeof params.maxBytes === "number" && params.maxBytes > 0 ? params.maxBytes : undefined;
				const res =
					waitFor && mode === "unread"
						? await manager.readWhenMatched(sessionId, waitFor, waitForMs, maxBytes, signal)
						: manager.read(sessionId, mode, maxBytes);
				updateStatus(ctx);
				return {
					content: [
						{
							type: "text",
							text: `${header(res)}\n${res.output || "(empty)"}`,
						},
					],
					details: res,
				};
			}

			const input = typeof params.input === "string" ? params.input : "";
			const waitMs = waitFor ? waitForMs : typeof params.waitMs === "number" && params.waitMs >= 0 ? params.waitMs : DEFAULT_WAIT_MS;
			manager.createOrGet(sessionId, ctx?.cwd ?? process.cwd());
			try {
				const res = await manager.send(sessionId, input, waitMs, params.raw === true, waitFor, signal);
				return {
					content: [
						{
							type: "text",
							text: `${header(res)}\n${res.output || "(no output)"}`,
						},
					],
					details: res,
				};
			} finally {
				updateStatus(ctx);
			}
		},
	});

	pi.on("session_shutdown", () => {
		manager.killAll();
	});
}
