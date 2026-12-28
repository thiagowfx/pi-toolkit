/**
 * Command aliases: /clear for /new, /rename for /name.
 * /rename with no argument shows the current session name.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Print and JSON modes have no UI and ctx.ui.notify() is a no-op there.
function report(ctx: ExtensionContext, message: string, level: "info" | "warning"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else console.error(`[alias] ${message}`);
}

export default function (pi: ExtensionAPI) {
	// Alias for the built-in /new command.
	pi.registerCommand("clear", {
		description: "Start a new session (alias for /new)",
		handler: async (_args, ctx) => {
			await ctx.newSession({
				parentSession: ctx.sessionManager.getSessionFile(),
			});
		},
	});

	// Alias for the built-in /name command.
	pi.registerCommand("rename", {
		description: "Set session display name (alias for /name)",
		handler: async (args, ctx) => {
			const name = args.trim();
			if (!name) {
				const currentName = pi.getSessionName();
				report(
					ctx,
					currentName ? `Session name: ${currentName}` : "Usage: /rename <name>",
					currentName ? "info" : "warning",
				);
				return;
			}

			pi.setSessionName(name);
		},
	});
}
