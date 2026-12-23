/**
 * absorb: file the session's learnings into the Obsidian journal.
 *
 *   /absorb [args]   run absorb now (fires the absorb skill; args go to the skill)
 *   /absorb auto     auto mode on: absorb runs on its own after every run
 *   /absorb on       same as /absorb auto
 *   /absorb off      auto mode off
 *
 * Auto mode starts off; turn it on for knowledge sessions with /absorb auto.
 * When a run started by a user prompt is about to
 * settle, the extension appends a hidden absorb reminder and requests one
 * continuation. The agent then writes the session note and topic updates per
 * its journal instructions, or replies with one short line when the turn
 * taught nothing worth keeping. The reminder fires once per prompt; the
 * continuation run it starts is not user-armed, so there is no loop.
 *
 * /absorb takes fixed subcommand words by explicit user request, against the
 * one-command-per-action convention in the repo AGENTS.md.
 *
 * The toggle persists in the session as a custom entry (never entering the
 * LLM context), so a resumed session keeps it. Subagent and dream children
 * (PI_SUBAGENT_CHILD / PI_DREAM_CHILD) load the package too; the extension
 * does nothing there.
 */

import {
	type AgentBeforeSettleEvent,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "absorb";
const STATE_ENTRY_TYPE = "absorb-state";
// Written by auto-absorb, this extension's previous name.
const LEGACY_STATE_ENTRY_TYPE = "auto-absorb-state";
const REMINDER_MESSAGE_TYPE = "absorb-reminder";
const AGENT_START_TIMEOUT_MS = 30_000;

const ABSORB_REMINDER = [
	"Auto-absorb: file what this turn taught into your Obsidian journal, per your journal instructions.",
	"Keep durable facts with their source and checked date, decisions and their reasons, and reusable commands and workarounds.",
	"Update the session note and the matching topic notes. Write directly; do not ask.",
	"If the turn taught nothing worth keeping (a trivial answer, no new facts or decisions), reply with one short line and write nothing.",
].join("\n");

interface PersistedState {
	version: 1;
	enabled: boolean;
}

interface State {
	enabled: boolean;
	// Armed by a user prompt; the absorb continuation itself does not re-arm.
	armed: boolean;
	// The absorb-now run must not arm auto mode: the skill already absorbed.
	skipArmOnce: boolean;
	onAgentStart?: () => void;
}

function isStateEntry(entry: SessionEntry): entry is SessionEntry & { data: PersistedState } {
	if (entry.type !== "custom") return false;
	if (entry.customType !== STATE_ENTRY_TYPE && entry.customType !== LEGACY_STATE_ENTRY_TYPE) return false;
	const data = (entry as { data?: Partial<PersistedState> }).data;
	return data?.version === 1 && typeof data.enabled === "boolean";
}

export default function (pi: ExtensionAPI) {
	if (process.env.PI_SUBAGENT_CHILD === "1" || process.env.PI_DREAM_CHILD === "1") return;

	const state: State = { enabled: false, armed: false, skipArmOnce: false };

	const updateStatus = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, state.enabled ? "✎ absorb" : undefined);
	};

	// Print and JSON modes have no UI and ctx.ui.notify() is a no-op there.
	const notify = (ctx: ExtensionContext, message: string): void => {
		if (ctx.hasUI) ctx.ui.notify(message, "info");
		else console.error(`[absorb] ${message}`);
	};

	const setEnabled = (enabled: boolean, ctx: ExtensionContext): void => {
		state.enabled = enabled;
		pi.appendEntry<PersistedState>(STATE_ENTRY_TYPE, { version: 1, enabled });
		updateStatus(ctx);
		notify(ctx, enabled ? "auto on: absorb runs after every run" : "auto off; /absorb still runs it now");
	};

	pi.registerCommand("absorb", {
		description: "Run absorb now (args go to the skill); /absorb auto|on|off toggles auto-absorb",
		handler: async (args, ctx) => {
			const word = args.trim().toLowerCase();
			if (word === "auto" || word === "on") {
				setEnabled(true, ctx);
				return;
			}
			if (word === "off") {
				setEnabled(false, ctx);
				return;
			}
			state.skipArmOnce = true;
			const command = args.trim() === "" ? "/skill:absorb" : `/skill:absorb ${args.trim()}`;
			if (ctx.isIdle()) pi.sendUserMessage(command, { expandPromptTemplates: true });
			else pi.sendUserMessage(command, { expandPromptTemplates: true, deliverAs: "followUp" });
			// Print and JSON modes exit when the command returns; hold the command
			// open until the absorb run settles. waitForIdle() alone returns at
			// once: the run marks the session busy only after its input hooks.
			if (ctx.mode === "print" || ctx.mode === "json") {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, AGENT_START_TIMEOUT_MS);
					state.onAgentStart = () => {
						clearTimeout(timer);
						resolve();
					};
				});
				await ctx.waitForIdle();
			}
		},
	});

	pi.on("agent_start", () => {
		state.onAgentStart?.();
		state.onAgentStart = undefined;
	});

	pi.on("before_agent_start", async (event) => {
		if (event.messageType !== "user") return;
		if (state.skipArmOnce) {
			state.skipArmOnce = false;
			return;
		}
		state.armed = true;
	});

	pi.on("agent_before_settle", async (event: AgentBeforeSettleEvent, _ctx) => {
		if (!state.enabled || !state.armed) return;
		state.armed = false;
		if (event.outcome !== "completed") return;
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: REMINDER_MESSAGE_TYPE,
					content: ABSORB_REMINDER,
					display: false,
				},
			],
			continue: true,
		};
	});

	// The latest toggle wins on resume; the default is auto off.
	pi.on("session_start", (_event, ctx) => {
		state.armed = false;
		state.skipArmOnce = false;
		const latest = ctx.sessionManager.getBranch().toReversed().find(isStateEntry);
		state.enabled = latest ? latest.data.enabled : false;
		updateStatus(ctx);
	});
}
