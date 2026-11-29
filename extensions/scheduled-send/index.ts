/**
 * Scheduled Send Extension
 *
 * Sends the current editor text after a delay instead of immediately.
 *
 * Shortcut: Alt+Shift+Enter
 *
 * Delay selection:
 * - If the message starts with a delay prefix like `30s: ...`, `5m: ...`,
 *   or `1h: ...`, that delay is used and the prefix is stripped.
 * - Otherwise a picker offers preset delays.
 *
 * The message is sent with pi.sendUserMessage() using deliverAs "followUp",
 * the same delivery mode as Alt+Enter: it queues while the agent is busy and
 * waits for it to finish, and it starts a turn immediately when the agent is
 * idle.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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

export default function (pi: ExtensionAPI) {
	pi.registerShortcut("alt+shift+enter", {
		description: "Send message after a delay",
		handler: async (ctx) => {
			const text = ctx.ui.getEditorText();
			if (!text.trim()) return;

			// Inline prefix, e.g. "5m: summarize the log", overrides the picker.
			const prefix = text.match(/^(\d+)(s|m|h):\s*/i);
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
				if (choice === undefined) return; // cancelled, keep editor text
				seconds = PRESETS.find((p) => p.label === choice)?.seconds;
			}

			if (!seconds || !message.trim()) return;

			ctx.ui.setEditorText("");
			const timer = setTimeout(() => {
				pi.sendUserMessage(message, { deliverAs: "followUp" });
				ctx.ui.notify(`Scheduled message sent after ${formatDelay(seconds)}`, "info");
			}, seconds * 1000);
			// Do not keep the process alive only for a pending timer.
			if (typeof timer === "object" && "unref" in timer) timer.unref();
			ctx.ui.notify(`Scheduled: sending in ${formatDelay(seconds)}`, "info");
		},
	});
}
