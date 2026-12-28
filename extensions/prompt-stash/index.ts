import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Port of Claude Code's Ctrl+S "stash the current prompt" shortcut.
//
//   ctrl+s        stash the current editor text aside and clear the editor
//   ctrl+shift+s  pop the most recent stash back into the editor
//   /stash        list stashed prompts
//   /stash-pop    pop the most recent stash back into the editor
//   /stash-clear  drop all stashes
//
// Stashes are a LIFO stack persisted in the session (via appendEntry), so they
// survive restarts and /reload. They never enter the LLM context.

const ENTRY_TYPE = "prompt-stash";

type StashState = { stack: string[] };

// Print and JSON modes have no UI and ctx.ui.notify() is a no-op there.
// Multi-line reports print bare; one-line notices get the extension prefix.
const report = (ctx: ExtensionContext, message: string, level: "info" | "warning" = "info") => {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else console.error(message.includes("\n") ? message : `[prompt-stash] ${message}`);
};

export default function (pi: ExtensionAPI) {
	const state: StashState = { stack: [] };

	// Rehydrate the stack from persisted entries on load / reload / resume.
	const rehydrate = (ctx: ExtensionContext) => {
		state.stack = [];
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === ENTRY_TYPE) {
				const data = entry.data as { stack?: string[] } | undefined;
				if (data?.stack) state.stack = [...data.stack];
			}
		}
	};

	const refreshStatus = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		if (state.stack.length === 0) {
			ctx.ui.setStatus("prompt-stash", undefined);
			return;
		}
		ctx.ui.setStatus("prompt-stash", `[⎇ ${state.stack.length} stashed]`);
	};

	const persist = (ctx: ExtensionContext) => {
		pi.appendEntry(ENTRY_TYPE, { stack: state.stack });
		refreshStatus(ctx);
	};

	const preview = (text: string) => {
		const oneLine = text.replace(/\s+/g, " ").trim();
		return oneLine.length > 48 ? `${oneLine.slice(0, 48)}…` : oneLine;
	};

	pi.on("session_start", async (_event, ctx) => {
		rehydrate(ctx);
		refreshStatus(ctx);
	});

	// Pop the most recent stash back into the editor. Only fills an empty
	// editor so we never clobber text the user has already started typing.
	const popIntoEditor = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return false;
		if (state.stack.length === 0) return false;
		if (ctx.ui.getEditorText().trim()) return false;
		const popped = state.stack.pop()!;
		persist(ctx);
		ctx.ui.setEditorText(popped);
		ctx.ui.notify(`Unstashed prompt (${state.stack.length} left)`, "info");
		return true;
	};

	// Auto-unstash: right after the prompt is submitted (before the agent
	// loop starts working), pop the most recent stash back into the editor.
	pi.on("before_agent_start", async (_event, ctx) => {
		popIntoEditor(ctx);
	});

	// before_agent_start only fires when a new run starts. Messages queued
	// while the agent is streaming (Enter = steer, Opt+Enter = follow-up)
	// join the active run instead, so they need the input event. The editor
	// is already cleared by the time input fires on those paths.
	pi.on("input", async (event, ctx) => {
		if (event.source !== "interactive") return;
		if (event.streamingBehavior === undefined) return;
		popIntoEditor(ctx);
	});

	// Stash: push current editor text, clear the editor.
	pi.registerShortcut("ctrl+s", {
		description: "Stash the current prompt",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") return;
			const text = ctx.ui.getEditorText();
			if (!text.trim()) {
				ctx.ui.notify("Nothing to stash", "info");
				return;
			}
			state.stack.push(text);
			persist(ctx);
			ctx.ui.setEditorText("");
			ctx.ui.notify(`Stashed prompt (${state.stack.length} on stack)`, "info");
		},
	});

	// Pop: restore the most recent stash into the editor.
	pi.registerShortcut("ctrl+shift+s", {
		description: "Pop the most recent stashed prompt",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") return;
			const popped = state.stack.pop();
			if (popped === undefined) {
				ctx.ui.notify("Stash is empty", "info");
				return;
			}
			persist(ctx);
			const current = ctx.ui.getEditorText();
			ctx.ui.setEditorText(current.trim() ? `${current}\n${popped}` : popped);
			ctx.ui.notify(`Popped stash (${state.stack.length} left)`, "info");
		},
	});

	pi.registerCommand("stash", {
		description: "List stashed prompts",
		handler: async (_args, ctx) => {
			if (state.stack.length === 0) {
				report(ctx, "No stashed prompts");
				return;
			}
			const lines = state.stack
				.map((t, i) => `${state.stack.length - i}. ${preview(t)}`)
				.reverse();
			report(ctx, `Stashed prompts:\n${lines.join("\n")}`);
		},
	});

	pi.registerCommand("stash-pop", {
		description: "Pop the most recent stashed prompt back into the editor",
		handler: async (_args, ctx) => {
			// Print and JSON modes have no editor to put the text in; popping would lose it.
			if (!ctx.hasUI) {
				console.error("[prompt-stash] /stash-pop needs an editor (TUI or RPC)");
				return;
			}
			const popped = state.stack.pop();
			if (popped === undefined) {
				ctx.ui.notify("Stash is empty", "info");
				return;
			}
			persist(ctx);
			const current = ctx.ui.getEditorText();
			ctx.ui.setEditorText(current.trim() ? `${current}\n${popped}` : popped);
			ctx.ui.notify(`Popped stash (${state.stack.length} left)`, "info");
		},
	});

	pi.registerCommand("stash-clear", {
		description: "Drop all stashed prompts",
		handler: async (_args, ctx) => {
			state.stack = [];
			persist(ctx);
			report(ctx, "Cleared all stashes");
		},
	});
}
