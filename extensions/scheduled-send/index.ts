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
 * to the next one. The `/schedule-cancel` command cancels all pending sends.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600 };

const PRESETS: Array<{ label: string; seconds: number }> = [
	{ label: "10 seconds", seconds: 10 },
	{ label: "30 seconds", seconds: 30 },
	{ label: "1 minute", seconds: 60 },
	{ label: "5 minutes", seconds: 300 },
	{ label: "15 minutes", seconds: 900 },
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

interface PendingSend {
	fireAt: number;
	timer: ReturnType<typeof setTimeout>;
}

export default function (pi: ExtensionAPI) {
	const pending: PendingSend[] = [];
	let ticker: ReturnType<typeof setInterval> | undefined;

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

		const entry = {} as PendingSend;
		entry.fireAt = Date.now() + seconds * 1000;
		entry.timer = setTimeout(() => {
			pending.splice(pending.indexOf(entry), 1);
			pi.sendUserMessage(message, { deliverAs: "followUp" });
			ctx.ui.notify(`Scheduled message sent after ${formatDelay(seconds)}`, "info");
			updateStatus(ctx);
		}, seconds * 1000);
		// Do not keep the process alive only for a pending timer.
		if (typeof entry.timer === "object" && "unref" in entry.timer) entry.timer.unref();
		pending.push(entry);
		if (!ticker) {
			ticker = setInterval(() => updateStatus(ctx), 1000);
			if (typeof ticker === "object" && "unref" in ticker) ticker.unref();
		}
		updateStatus(ctx);
		ctx.ui.notify(`Scheduled: sending in ${formatDelay(seconds)}`, "info");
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
				const input = await ctx.ui.input("Message to schedule:", "5m: ...");
				if (!input) return;
				text = input;
			}
			await schedule(ctx, text);
		},
	});

	pi.registerCommand("schedule-cancel", {
		description: "Cancel all pending scheduled sends",
		handler: async (_args, ctx) => {
			const count = pending.length;
			for (const p of pending) clearTimeout(p.timer);
			pending.length = 0;
			updateStatus(ctx);
			ctx.ui.notify(count === 0 ? "No scheduled sends pending" : `Cancelled ${count} scheduled send${count === 1 ? "" : "s"}`, "info");
		},
	});
}
