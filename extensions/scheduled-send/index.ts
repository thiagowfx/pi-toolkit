/**
 * Scheduled Send Extension
 *
 * Sends the current editor text after a delay instead of immediately.
 *
 * Two entry points:
 * - Shortcut Alt+Shift+Enter schedules the current editor text.
 * - Command `/schedule 5m: check the build` schedules the given text. With no
 *   arguments it asks for the message, then offers the delay picker.
 *
 * Delay selection:
 * - If the message starts with a delay prefix like `30s: ...`, `5m ...`,
 *   or `1h: ...` (the colon is optional), that delay is used and the prefix
 *   is stripped.
 * - Otherwise a picker offers preset delays.
 *
 * The message is sent with pi.sendUserMessage() using deliverAs "followUp",
 * the same delivery mode as Alt+Enter: it queues while the agent is busy and
 * waits for it to finish, and it starts a turn immediately when the agent is
 * idle.
 *
 * While sends are pending, the footer status shows the count and a countdown
 * to the next one. `/schedules` lists pending sends and cancels individual
 * ones; `/schedule-cancel` cancels all pending sends.
 *
 * Pending sends persist as session entries (one snapshot of the list per
 * change; the latest wins), so they survive /reload, /resume, and crashes.
 * On session start the list is rebuilt and the timers re-armed. A send whose
 * fire time passed while pi was down fires at once when it is less than
 * 5 minutes overdue; older sends are dropped with a notification listing
 * them, never fired silently.
 *
 * While sends are pending, pi reports `working` over OSC 7501 instead of
 * `done` or `idle`, so herdr-app and other agent dashboards do not show the
 * session as finished. `blocked` and `error` reports pass through.
 */

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	type ProgramStatus,
	type Terminal,
	truncateToWidth,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600 };

const PRESETS: Array<{ label: string; seconds: number }> = [
	{ label: "10 seconds", seconds: 10 },
	{ label: "30 seconds", seconds: 30 },
	{ label: "1 minute", seconds: 60 },
	{ label: "5 minutes", seconds: 300 },
	{ label: "10 minutes", seconds: 600 },
	{ label: "15 minutes", seconds: 900 },
	{ label: "30 minutes", seconds: 1800 },
	{ label: "1 hour", seconds: 3600 },
];

function formatDelay(seconds: number): string {
	if (seconds % 3600 === 0) return `${seconds / 3600}h`;
	if (seconds % 60 === 0) return `${seconds / 60}m`;
	return `${seconds}s`;
}

function formatCountdown(seconds: number): string {
	if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h${Math.floor((seconds % 3600) / 60)}m`;
	if (seconds >= 60) return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
	return `${seconds}s`;
}

const clock = (t: number) => new Date(t).toTimeString().slice(0, 5);

// Fallback for a fired send whose run never starts, so the status does not stay `working`.
const RUN_START_GRACE_MS = 2000;
// How overdue a send may be at rebuild time and still fire instead of being dropped.
const OVERDUE_GRACE_MS = 5 * 60_000;

const STATE_ENTRY_TYPE = "scheduled-send-state";

interface PendingSend {
	message: string;
	fireAt: number;
	timer: ReturnType<typeof setTimeout>;
	preview: string;
}

interface PersistedSend {
	message: string;
	fireAt: number;
}

interface PersistedState {
	version: 1;
	sends: PersistedSend[];
}

function isStateEntry(entry: SessionEntry): entry is SessionEntry & { data: PersistedState } {
	if (entry.type !== "custom" || entry.customType !== STATE_ENTRY_TYPE) return false;
	const data = (entry as { data?: Partial<PersistedState> }).data;
	return data?.version === 1 && Array.isArray(data.sends);
}

// Print and JSON modes have no UI and ctx.ui.notify() is a no-op there.
// Multi-line reports print bare; one-line notices get the extension prefix.
function report(ctx: ExtensionContext, message: string, level: "info" | "warning" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else console.error(message.includes("\n") ? message : `[scheduled-send] ${message}`);
}

export default function (pi: ExtensionAPI) {
	const pending: PendingSend[] = [];
	let ticker: ReturnType<typeof setInterval> | undefined;
	let grace: ReturnType<typeof setTimeout> | undefined;

	// Program status (OSC 7501, https://www.superlogical.com/rex/docs/build/program-status).
	// Pi reports it and offers extensions no way to hold it at `working`, so we wrap the
	// terminal's setProgramStatus: pi's reports go through programStatus() below.
	let terminal: Terminal | undefined;
	let forward: Terminal["setProgramStatus"] | undefined;
	let wrapper: Terminal["setProgramStatus"] | undefined;
	let original: Terminal["setProgramStatus"] | undefined;
	// Pi reports `idle` at startup and on session switch, before session_start reaches us.
	let piStatus: ProgramStatus = { state: "idle", app: "pi" };

	function programStatus(): ProgramStatus {
		if (pending.length === 0 || (piStatus.state !== "done" && piStatus.state !== "idle")) return piStatus;
		const next = Math.min(...pending.map((p) => p.fireAt));
		const count = `${pending.length} scheduled send${pending.length === 1 ? "" : "s"}`;
		return { state: "working", app: piStatus.app, message: `${count}, next at ${clock(next)}` };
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
			"scheduled-send-terminal",
			(tui) => {
				found = tui.terminal;
				return { render: () => [], invalidate: () => {} };
			},
			{ placement: "belowEditor" },
		);
		ctx.ui.setWidget("scheduled-send-terminal", undefined);
		if (!found) return;
		const target = found;
		const previous = target.setProgramStatus;
		terminal = target;
		original = previous;
		forward = (status) => previous.call(target, status);
		wrapper = (status) => {
			piStatus = status;
			reportProgramStatus();
		};
		target.setProgramStatus = wrapper;
	}

	function unhookProgramStatus() {
		if (!terminal || !original) return;
		if (terminal.setProgramStatus === wrapper) terminal.setProgramStatus = original;
		forward?.(piStatus);
		// Another extension's wrapper can still call ours, so `forward` stays.
		terminal = wrapper = original = undefined;
	}

	pi.on("session_start", async (_event, ctx) => {
		hookProgramStatus(ctx);
		rebuild(ctx);
	});

	// The timers hold this instance's ctx, which is stale after /reload, /new,
	// /resume, and /fork; a stale ctx throws, and pi exits on the uncaught error.
	// The persisted entries stay, so the next instance re-arms the sends.
	pi.on("session_shutdown", async () => {
		for (const p of pending) clearTimeout(p.timer);
		pending.length = 0;
		if (ticker) clearInterval(ticker);
		ticker = undefined;
		if (grace) clearTimeout(grace);
		grace = undefined;
		unhookProgramStatus();
	});

	function updateStatus(ctx: { ui: { setStatus: (key: string, text?: string) => void } }) {
		if (pending.length === 0) {
			ctx.ui.setStatus("scheduled-send", undefined);
			if (ticker) {
				clearInterval(ticker);
				ticker = undefined;
			}
			return;
		}
		const next = Math.min(...pending.map((p) => p.fireAt));
		const remaining = Math.max(0, Math.ceil((next - Date.now()) / 1000));
		ctx.ui.setStatus("scheduled-send", `⏰ ${pending.length} scheduled, next in ${formatCountdown(remaining)} · /schedule-cancel to cancel`);
	}

	// Snapshot of the pending list; the latest entry wins on rebuild.
	function persist() {
		pi.appendEntry<PersistedState>(STATE_ENTRY_TYPE, {
			version: 1,
			sends: pending.map((p) => ({ message: p.message, fireAt: p.fireAt })),
		});
	}

	function cancelEntry(entry: PendingSend) {
		clearTimeout(entry.timer);
		const index = pending.indexOf(entry);
		if (index === -1) return;
		pending.splice(index, 1);
		persist();
	}

	function fire(entry: PendingSend, ctx: ExtensionContext) {
		cancelEntry(entry);
		updateStatus(ctx);
		pi.sendUserMessage(entry.message, { deliverAs: "followUp" });
		// Reporting pi's resting status now would flash `done` before the run reports
		// `working`, and herdr-app treats `done` as finished.
		if (pending.length > 0) {
			reportProgramStatus();
		} else {
			if (grace) clearTimeout(grace);
			grace = setTimeout(() => {
				grace = undefined;
				if (pending.length === 0 && ctx.isIdle()) reportProgramStatus();
			}, RUN_START_GRACE_MS);
			if (typeof grace === "object" && "unref" in grace) grace.unref();
		}
	}

	function arm(ctx: ExtensionContext, message: string, fireAt: number, delaySeconds: number) {
		const entry = {} as PendingSend;
		entry.message = message;
		entry.fireAt = fireAt;
		entry.preview = message.split("\n", 1)[0];
		entry.timer = setTimeout(() => {
			fire(entry, ctx);
			ctx.ui.notify(`Scheduled message sent after ${formatDelay(delaySeconds)}`, "info");
		}, Math.max(0, fireAt - Date.now()));
		// Do not keep the process alive only for a pending timer.
		if (typeof entry.timer === "object" && "unref" in entry.timer) entry.timer.unref();
		pending.push(entry);
		if (!ticker) {
			ticker = setInterval(() => updateStatus(ctx), 1000);
			if (typeof ticker === "object" && "unref" in ticker) ticker.unref();
		}
		updateStatus(ctx);
		hookProgramStatus(ctx);
		reportProgramStatus();
	}

	// Re-arms the sends persisted before a reload, resume, or crash. A send
	// whose fire time passed while pi was down fires at once when it is barely
	// overdue; older ones are dropped and listed, never fired silently.
	function rebuild(ctx: ExtensionContext) {
		const latest = ctx.sessionManager.getBranch().toReversed().find(isStateEntry);
		if (!latest) return;
		const now = Date.now();
		let armed = 0;
		let stateChanged = false;
		const dropped: string[] = [];
		for (const send of latest.data.sends) {
			if (pending.some((p) => p.message === send.message && p.fireAt === send.fireAt)) continue;
			const overdue = now - send.fireAt;
			if (overdue < 0) {
				arm(ctx, send.message, send.fireAt, Math.round(-overdue / 1000));
				armed++;
			} else if (overdue <= OVERDUE_GRACE_MS) {
				pi.sendUserMessage(send.message, { deliverAs: "followUp" });
				ctx.ui.notify(`Overdue scheduled message sent: ${send.message.split("\n", 1)[0]}`, "info");
				stateChanged = true;
			} else {
				dropped.push(send.message.split("\n", 1)[0]);
				stateChanged = true;
			}
		}
		// Keep dropped and just-fired sends from coming back on the next reload.
		if (stateChanged) persist();
		if (armed > 0) ctx.ui.notify(`Restored ${armed} scheduled send${armed === 1 ? "" : "s"}`, "info");
		if (dropped.length > 0) {
			ctx.ui.notify(
				`Dropped ${dropped.length} overdue scheduled send${dropped.length === 1 ? "" : "s"}:\n${dropped.map((d) => `  · ${d}`).join("\n")}`,
				"warning",
			);
		}
	}

	// Schedules `text` for later delivery. Returns true when a send was armed.
	async function schedule(ctx: ExtensionContext, text: string): Promise<boolean> {
		if (!text.trim()) return false;

		// Inline prefix, e.g. "5m summarize the log" or "5m: summarize the log",
		// overrides the picker. The word boundary keeps "5minutes" from parsing
		// as a 5-minute delay.
		const prefix = text.match(/^(\d+)(s|m|h)\b:?\s*/i);
		let seconds: number | undefined;
		let message = text;

		if (prefix) {
			seconds = Number(prefix[1]) * UNIT_SECONDS[prefix[2].toLowerCase()];
			message = text.slice(prefix[0].length);
		} else {
			const choice = await ctx.ui.select(
				"Send after:",
				PRESETS.map((p) => p.label),
			);
			if (choice === undefined) return false; // cancelled
			seconds = PRESETS.find((p) => p.label === choice)?.seconds;
		}

		if (!seconds || !message.trim()) return false;

		arm(ctx, message, Date.now() + seconds * 1000, seconds);
		persist();
		report(ctx, `Scheduled: sending in ${formatDelay(seconds)}`);
		return true;
	}

	pi.registerShortcut("alt+shift+enter", {
		description: "Send message after a delay",
		handler: async (ctx) => {
			const text = ctx.ui.getEditorText();
			if (await schedule(ctx, text)) ctx.ui.setEditorText("");
		},
	});

	pi.registerCommand("schedule", {
		description: "Send a message after a delay, e.g. /schedule 5m: check the build",
		handler: async (args, ctx) => {
			let text = args.trim();
			if (!text) {
				if (!ctx.hasUI) {
					report(ctx, "Usage: /schedule <delay>: <message>, e.g. /schedule 5m: check the build", "warning");
					return;
				}
				const input = await ctx.ui.input("Message to schedule:", "5m: ...");
				if (!input) return;
				text = input;
			}
			await schedule(ctx, text);
		},
	});

	pi.registerCommand("schedules", {
		description: "Show pending scheduled sends (↑/↓/j/k move, enter/x cancel, c cancel all; plain printout outside the TUI)",
		handler: async (_args, ctx) => {
			const sorted = () => [...pending].sort((a, b) => a.fireAt - b.fireAt);
			const remaining = (t: number) => formatCountdown(Math.max(0, Math.ceil((t - Date.now()) / 1000)));
			const lineFor = (p: PendingSend) => `⏰ in ${remaining(p.fireAt)} · at ${clock(p.fireAt)} · ${p.preview}`;

			if (ctx.mode !== "tui") {
				const lines =
					pending.length === 0
						? ["No scheduled sends pending"]
						: [`${pending.length} scheduled send${pending.length === 1 ? "" : "s"}`];
				sorted().forEach((p, i) => lines.push(`  ${i + 1}. ${lineFor(p)}`));
				report(ctx, lines.join("\n"));
				return;
			}

			await ctx.ui.custom<void>((tui, theme, kb, done) => {
				let cursor = 0;
				let confirmingClear = false;
				let cachedWidth: number | undefined;
				let cachedLines: string[] | undefined;
				// Mouse geometry, recorded on each render: local y of each row and of the buttons line.
				let rowY: number[] = [];
				let buttonsY = -1;
				let buttons: { x0: number; x1: number; action: "clear" | "close" | "yes" | "no" }[] = [];
				const invalidate = () => {
					cachedWidth = undefined;
					cachedLines = undefined;
				};
				let closed = false;
				const close = () => {
					if (closed) return;
					closed = true;
					clearInterval(tick);
					done();
				};
				// Keep the countdowns ticking while the overlay is open.
				const tick = setInterval(() => {
					invalidate();
					tui.requestRender();
				}, 1000);
				if (typeof tick === "object" && "unref" in tick) tick.unref();
				const cancelAt = (index: number) => {
					const sends = sorted();
					const entry = sends[index];
					if (!entry) return;
					cancelEntry(entry);
					updateStatus(ctx);
					reportProgramStatus();
					if (cursor >= sends.length - 1) cursor = Math.max(0, sends.length - 2);
				};
				const clearAll = () => {
					confirmingClear = false;
					for (const p of [...pending]) cancelEntry(p);
					updateStatus(ctx);
					reportProgramStatus();
					cursor = 0;
				};
				return {
					invalidate,
					render(width: number): string[] {
						if (cachedLines && cachedWidth === width) return cachedLines;
						const sends = sorted();
						const fit = (line: string) => truncateToWidth(line, width, "…");
						const lines = [fit(theme.fg("accent", ` Scheduled sends (${sends.length})`)), ""];
						if (sends.length === 0) {
							lines.push(fit(theme.fg("dim", "  No scheduled sends pending.")));
							rowY = [];
						} else {
							rowY = sends.map((_, i) => lines.length + i);
							sends.forEach((p, i) => {
								const mark = i === cursor ? theme.fg("accent", "❯") : " ";
								const content = `${mark} ${lineFor(p)}`;
								const pad = Math.max(1, width - 2 - visibleWidth(content));
								lines.push(fit(`${content}${" ".repeat(pad)}${theme.fg("dim", "✕")}`));
							});
						}
						lines.push("");
						if (confirmingClear) {
							lines.push(fit(theme.fg("warning", `Cancel all ${sends.length} scheduled sends? (y/n)`)));
						} else {
							lines.push(fit(theme.fg("dim", "↑/↓/j/k move · enter/x cancel · c cancel all · q/esc close")));
						}
						const left = confirmingClear
							? { label: "[ yes ]", action: "yes" as const }
							: { label: "[ cancel all ]", action: "clear" as const };
						const right = confirmingClear
							? { label: "[ no ]", action: "no" as const }
							: { label: "[ close ]", action: "close" as const };
						const prefix = "  ";
						const gap = "  ";
						buttons = [
							{ x0: prefix.length, x1: prefix.length + left.label.length - 1, action: left.action },
							{
								x0: prefix.length + left.label.length + gap.length,
								x1: prefix.length + left.label.length + gap.length + right.label.length - 1,
								action: right.action,
							},
						];
						buttonsY = lines.length;
						lines.push(fit(`${prefix}${theme.fg("dim", left.label)}${gap}${theme.fg("dim", right.label)}`));
						cachedWidth = width;
						cachedLines = lines;
						return lines;
					},
					handleInput(data: string): void {
						if (confirmingClear) {
							if (matchesKey(data, "y")) {
								clearAll();
							} else if (matchesKey(data, "n") || matchesKey(data, "q") || kb.matches(data, "tui.select.cancel")) {
								confirmingClear = false;
							}
							// Other keys keep the confirmation open.
							invalidate();
							tui.requestRender();
							return;
						}
						if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c") || matchesKey(data, "q")) {
							close();
							return;
						}
						const sends = sorted();
						if (sends.length === 0) return;
						if (kb.matches(data, "tui.select.up") || matchesKey(data, "k")) {
							cursor = (cursor - 1 + sends.length) % sends.length;
						} else if (kb.matches(data, "tui.select.down") || matchesKey(data, "j")) {
							cursor = (cursor + 1) % sends.length;
						} else if (kb.matches(data, "tui.select.confirm") || matchesKey(data, "x")) {
							cancelAt(cursor);
						} else if (matchesKey(data, "c")) {
							confirmingClear = true;
						} else {
							return;
						}
						invalidate();
						tui.requestRender();
					},
					handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
						if (event.type !== "click" || event.button !== "left") return undefined;
						if (event.y === buttonsY) {
							const hit = buttons.find((b) => event.x >= b.x0 && event.x <= b.x1);
							if (hit) {
								if (hit.action === "close") {
									close();
									return { handled: true };
								}
								if (hit.action === "yes") clearAll();
								else if (hit.action === "no") confirmingClear = false;
								else if (pending.length > 0) confirmingClear = true;
								invalidate();
								tui.requestRender();
								return { handled: true };
							}
						}
						// Like unmatched keys: other clicks do not dismiss the confirmation.
						if (confirmingClear) return { handled: true };
						const row = rowY.indexOf(event.y);
						if (row !== -1) {
							if (event.x >= event.width - 2 || event.clickCount === 2) cancelAt(row);
							else cursor = row;
							invalidate();
							tui.requestRender();
							return { handled: true };
						}
						return undefined;
					},
				};
			});
		},
	});

	pi.registerCommand("schedule-cancel", {
		description: "Cancel all pending scheduled sends",
		handler: async (_args, ctx) => {
			const count = pending.length;
			for (const p of [...pending]) cancelEntry(p);
			updateStatus(ctx);
			reportProgramStatus();
			report(ctx, count === 0 ? "No scheduled sends pending" : `Cancelled ${count} scheduled send${count === 1 ? "" : "s"}`);
		},
	});
}
