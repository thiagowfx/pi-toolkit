/**
 * Awake Guard Extension
 *
 * Keeps the Mac awake while the agent runs a turn: prevents idle system sleep
 * during long builds, big bash commands, or remote sessions, so the agent
 * does not stall mid-run. The display can still sleep.
 *
 * - On agent_start it acquires a lock; on agent_end it releases it. Locks are
 *   reference-counted, so overlapping holders keep the guard active until the
 *   last one releases.
 * - While a lock is held it spawns one child:
 *   `/usr/bin/caffeinate -i -t 1800 -w <pi-pid>`. `-i` blocks idle system
 *   sleep, `-w` ties caffeinate to the pi process (pi exits, caffeinate
 *   dies), and `-t 1800` adds a 30-minute hard timeout as a failsafe.
 * - session_shutdown releases all locks; a process exit handler and a
 *   max-hold safety timer cover crashes and hung runs. No orphaned
 *   caffeinate processes.
 * - macOS only; a no-op on other platforms.
 *
 * Forked from the Awake Guard module of chenglong-liu/pi-toolkit (MIT, see
 * LICENSE in this directory). Dropped: the /toolkit command, module toggles,
 * the usage tracker, and the other five toolkit modules. The reference
 * counting and caffeinate lifecycle stay the same.
 */

import { type ChildProcess, spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_HOLD_MS = 30 * 60 * 1000;

export class AwakeGuard {
	private activeLocks: string[] = [];
	private child: ChildProcess | null = null;
	private maxHoldTimer: ReturnType<typeof setTimeout> | null = null;
	private exitListenerAttached = false;
	private readonly exitHandler = () => {
		this.releaseAll();
	};

	private attachExitListener(): void {
		if (!this.exitListenerAttached) {
			process.once("exit", this.exitHandler);
			this.exitListenerAttached = true;
		}
	}

	private detachExitListener(): void {
		if (this.exitListenerAttached) {
			process.removeListener("exit", this.exitHandler);
			this.exitListenerAttached = false;
		}
	}

	acquire(reason?: string): void {
		const prevCount = this.activeLocks.length;
		this.activeLocks.push(reason && reason.trim().length > 0 ? reason.trim() : "default");
		this.refreshSafetyTimer();
		if (prevCount === 0) {
			this.spawnChildIfEligible();
		}
	}

	release(reason?: string): void {
		if (this.activeLocks.length === 0) {
			return;
		}
		if (reason && reason.trim().length > 0) {
			const idx = this.activeLocks.indexOf(reason.trim());
			if (idx !== -1) {
				this.activeLocks.splice(idx, 1);
			} else {
				this.activeLocks.pop();
			}
		} else {
			this.activeLocks.pop();
		}
		if (this.activeLocks.length === 0) {
			this.clearSafetyTimer();
			this.terminateChild();
		}
	}

	releaseAll(): void {
		this.clearSafetyTimer();
		this.activeLocks = [];
		this.terminateChild();
	}

	get pid(): number | null {
		return this.child?.pid ?? null;
	}

	private refreshSafetyTimer(): void {
		this.clearSafetyTimer();
		if (this.activeLocks.length === 0) {
			return;
		}
		const timer = setTimeout(() => {
			this.releaseAll();
		}, MAX_HOLD_MS);
		if (typeof timer === "object" && timer !== null && "unref" in timer) {
			(timer as { unref?: () => void }).unref?.();
		}
		this.maxHoldTimer = timer;
	}

	private clearSafetyTimer(): void {
		if (this.maxHoldTimer !== null) {
			clearTimeout(this.maxHoldTimer);
			this.maxHoldTimer = null;
		}
	}

	private spawnChildIfEligible(): void {
		if (process.platform !== "darwin" || this.child !== null) {
			return;
		}
		try {
			const spawned = spawn("/usr/bin/caffeinate", ["-i", "-t", "1800", "-w", String(process.pid)], {
				stdio: "ignore",
				detached: false,
			});
			this.child = spawned;
			this.attachExitListener();
			spawned.on("error", () => {
				if (this.child === spawned) {
					this.child = null;
					this.detachExitListener();
				}
			});
			spawned.on("exit", () => {
				if (this.child === spawned) {
					this.child = null;
					this.detachExitListener();
				}
			});
		} catch {
			this.child = null;
			this.detachExitListener();
		}
	}

	private terminateChild(): void {
		this.detachExitListener();
		if (!this.child) {
			return;
		}
		const current = this.child;
		this.child = null;
		try {
			current.kill("SIGTERM");
		} catch {
			return;
		}
	}
}

export default function awakeGuardExtension(pi: ExtensionAPI): void {
	const guard = new AwakeGuard();

	pi.on("agent_start", () => {
		guard.acquire("agent-run");
	});

	pi.on("agent_end", () => {
		guard.release("agent-run");
	});

	pi.on("session_shutdown", () => {
		guard.releaseAll();
	});
}
