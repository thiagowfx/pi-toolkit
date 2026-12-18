/**
 * Subagent Extension
 *
 * Runs a task in a background `pi` child process, so the main session stays
 * free. The child's final answer comes back as a message that starts a new
 * turn (or queues as a follow-up while the agent is busy).
 *
 * - Tool `subagent`: the model calls it when you ask, e.g. "do foo in a subagent".
 * - Command `/subagent <task>`: start one directly, without a model turn.
 * - Command `/subagents`: list runs; pick a running one to stop it.
 * - Widget above the editor: one row per running child with its activity.
 *
 * Each child saves its session, so `pi --session <id>` opens its transcript.
 * Children stop when this session shuts down (quit, /new, /resume, /reload).
 *
 * A minimal take on https://github.com/nicobailon/pi-subagents (MIT): one
 * background mode, no agent definitions, chains, or workflows.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const CHILD_ENV = "PI_SUBAGENT_CHILD";
const MESSAGE_TYPE = "subagent-result";
const WIDGET_KEY = "subagent";
const MAX_WIDGET_ROWS = 6;
const MAX_RUNNING = 8;
const MAX_OUTPUT_CHARS = 50_000;
const COLLAPSED_LINES = 12;

type Status = "running" | "completed" | "failed" | "stopped";

interface Run {
	id: number;
	task: string;
	cwd: string;
	model?: string;
	status: Status;
	startedAt: number;
	endedAt?: number;
	sessionId?: string;
	turns: number;
	cost: number;
	activity: string;
	output: string;
	error?: string;
	stderr: string;
	proc?: ChildProcess;
}

interface ResultDetails {
	id: number;
	task: string;
	status: Status;
	elapsedMs: number;
	turns: number;
	cost: number;
	sessionId?: string;
	output: string;
	error?: string;
}

// Same resolution as pi's example subagent: reuse the running pi entry point
// when there is one, so the child runs the same pi version as the parent.
function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const isBunVirtual = script?.startsWith("/$bunfs/root/");
	if (script && !isBunVirtual && existsSync(script)) {
		return { command: process.execPath, args: [script, ...args] };
	}
	if (!/^(node|bun)(\.exe)?$/i.test(basename(process.execPath))) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatElapsed(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

function assistantText(message: AssistantMessage): string {
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function describeTool(name: string, args: Record<string, unknown> | undefined): string {
	const arg = name === "bash" ? args?.command : (args?.path ?? args?.file_path);
	if (typeof arg !== "string" || !arg.trim()) return name;
	return `${name} ${oneLine(name === "bash" ? arg : basename(arg), 24)}`;
}

function statusIcon(status: Status): string {
	return status === "completed" ? "✓" : status === "running" ? "⧗" : "✗";
}

function summary(run: Run | ResultDetails, elapsedMs: number): string {
	const parts = [run.status, formatElapsed(elapsedMs), `${run.turns} turn${run.turns === 1 ? "" : "s"}`];
	if (run.cost > 0) parts.push(`$${run.cost.toFixed(3)}`);
	return parts.join(" · ");
}

export default function (pi: ExtensionAPI) {
	// Children load this package too; do not let them spawn grandchildren.
	if (process.env[CHILD_ENV] === "1") return;

	const runs: Run[] = [];
	let nextId = 1;
	let ui: ExtensionContext["ui"] | undefined;
	let active = false;

	const running = () => runs.filter((r) => r.status === "running");

	// Sticky widget above the editor, like the todo list: registered once while
	// any child runs, repainted via requestRender(), removed when none run.
	let tui: TUI | undefined;
	let widgetRegistered = false;
	let ticker: ReturnType<typeof setInterval> | undefined;

	const stopTicker = () => {
		if (ticker) clearInterval(ticker);
		ticker = undefined;
	};

	const renderWidget = (theme: Theme, width: number): string[] => {
		const list = running();
		if (list.length === 0) return [];
		const now = Date.now();
		const fit = (line: string) => truncateToWidth(line, width, "…");
		const shown = list.slice(0, MAX_WIDGET_ROWS);
		const hidden = list.length - shown.length;
		const lines = [fit(theme.fg("accent", `● Subagents (${list.length} running)`))];
		shown.forEach((run, i) => {
			const branch = i === shown.length - 1 && hidden === 0 ? "└─" : "├─";
			const head = `${theme.fg("accent", `#${run.id}`)} ${run.activity} ${theme.fg("dim", formatElapsed(now - run.startedAt))}`;
			lines.push(fit(`${theme.fg("dim", branch)} ${head} ${theme.fg("muted", `— ${oneLine(run.task, width)}`)}`));
		});
		if (hidden > 0) lines.push(fit(theme.fg("dim", `└─ +${hidden} more (/subagents)`)));
		lines.push("");
		return lines;
	};

	const refreshWidget = () => {
		if (!active || !ui) return;
		if (running().length === 0) {
			stopTicker();
			if (widgetRegistered) ui.setWidget(WIDGET_KEY, undefined);
			widgetRegistered = false;
			tui = undefined;
			return;
		}
		if (!widgetRegistered) {
			const host = ui;
			host.setWidget(
				WIDGET_KEY,
				(t, theme) => {
					tui = t;
					return { render: (width: number) => renderWidget(host.theme ?? theme, width), invalidate: () => {} };
				},
				{ placement: "aboveEditor" },
			);
			widgetRegistered = true;
		} else {
			tui?.requestRender();
		}
		if (!ticker) {
			ticker = setInterval(() => tui?.requestRender(), 1000);
			ticker.unref();
		}
	};

	const setActivity = (run: Run, activity: string) => {
		if (run.activity === activity) return;
		run.activity = activity;
		tui?.requestRender();
	};

	const deliver = (run: Run) => {
		if (!active) return;
		const elapsedMs = (run.endedAt ?? Date.now()) - run.startedAt;
		let output = run.output || "(no output)";
		if (output.length > MAX_OUTPUT_CHARS) {
			output = `${output.slice(0, MAX_OUTPUT_CHARS)}\n\n[output truncated; full transcript in the child session]`;
		}
		const lines = [
			`Subagent #${run.id} ${summary(run, elapsedMs)}.`,
			`Task: ${run.task}`,
		];
		if (run.sessionId) lines.push(`Transcript: pi --session ${run.sessionId}`);
		if (run.error) lines.push(`Error: ${run.error}`);
		lines.push("", output);
		const details: ResultDetails = {
			id: run.id,
			task: run.task,
			status: run.status,
			elapsedMs,
			turns: run.turns,
			cost: run.cost,
			sessionId: run.sessionId,
			output,
			error: run.error,
		};
		pi.sendMessage(
			{ customType: MESSAGE_TYPE, content: lines.join("\n"), display: true, details },
			{ deliverAs: "followUp", triggerTurn: true },
		);
	};

	const start = (task: string, ctx: ExtensionContext, model?: string): Run => {
		const args = ["--mode", "json", "-p", "--name", `subagent: ${oneLine(task, 60)}`];
		const inherited = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		const effectiveModel = model ?? inherited;
		if (effectiveModel) args.push("--model", effectiveModel);
		if (!model) args.push("--thinking", pi.getThinkingLevel());
		args.push("--", `Task: ${task}`);

		const run: Run = {
			id: nextId++,
			task,
			cwd: ctx.cwd,
			model: effectiveModel,
			status: "running",
			startedAt: Date.now(),
			turns: 0,
			cost: 0,
			activity: "starting",
			output: "",
			stderr: "",
		};
		runs.push(run);

		const finish = (status: Status, error?: string) => {
			if (run.status !== "running") return;
			run.status = status;
			run.error = error;
			run.endedAt = Date.now();
			run.proc = undefined;
			refreshWidget();
			deliver(run);
		};

		const onEvent = (line: string) => {
			if (!line.trim()) return;
			let event: {
				type?: string;
				id?: string;
				toolName?: string;
				args?: Record<string, unknown>;
				message?: AssistantMessage;
			};
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			if (event.type === "session" && event.id) run.sessionId = event.id;
			if (event.type === "turn_start" || event.type === "tool_execution_end") setActivity(run, "thinking");
			if (event.type === "tool_execution_start" && event.toolName) {
				setActivity(run, describeTool(event.toolName, event.args));
			}
			if (event.type !== "message_end" || event.message?.role !== "assistant") return;
			const message = event.message;
			run.turns++;
			run.cost += message.usage?.cost?.total ?? 0;
			const text = assistantText(message);
			if (text) run.output = text;
			if (message.stopReason === "error") run.error = message.errorMessage ?? "model error";
			if (active && message.usage) {
				pi.appendUsage({
					kind: "subagent",
					provider: message.provider,
					model: message.model,
					usage: message.usage,
					note: `#${run.id}`,
				});
			}
		};

		const invocation = piInvocation(args);
		let proc: ChildProcess;
		try {
			proc = spawn(invocation.command, invocation.args, {
				cwd: ctx.cwd,
				env: { ...process.env, [CHILD_ENV]: "1" },
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			finish("failed", `spawn failed: ${error instanceof Error ? error.message : String(error)}`);
			return run;
		}
		run.proc = proc;

		let buffer = "";
		proc.stdout?.on("data", (chunk: Buffer) => {
			const lines = (buffer + chunk.toString()).split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) onEvent(line);
		});
		proc.stderr?.on("data", (chunk: Buffer) => {
			run.stderr = (run.stderr + chunk.toString()).slice(-4000);
		});
		proc.on("error", (error) => finish("failed", `spawn failed: ${error.message}`));
		proc.on("close", (code, signal) => {
			if (buffer.trim()) onEvent(buffer);
			if (signal) finish("stopped", `terminated by ${signal}`);
			else if (code !== 0) finish("failed", `exit code ${code}: ${oneLine(run.stderr, 500)}`);
			else if (run.error) finish("failed", run.error);
			else finish("completed");
		});

		refreshWidget();
		return run;
	};

	const stop = (run: Run) => {
		if (run.status !== "running" || !run.proc) return;
		const proc = run.proc;
		proc.kill("SIGTERM");
		const timer = setTimeout(() => {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
		}, 5000);
		timer.unref();
	};

	pi.on("session_start", (_event, ctx) => {
		active = true;
		ui = ctx.ui;
		widgetRegistered = false;
		tui = undefined;
		refreshWidget();
	});

	pi.on("session_shutdown", () => {
		stopTicker();
		if (widgetRegistered) ui?.setWidget(WIDGET_KEY, undefined);
		widgetRegistered = false;
		tui = undefined;
		active = false;
		for (const run of running()) stop(run);
	});

	pi.registerMessageRenderer<ResultDetails>(MESSAGE_TYPE, (message, { expanded }, theme) => {
		const d = message.details;
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		if (!d) {
			box.addChild(new Text(String(message.content)));
			return box;
		}
		const color = d.status === "completed" ? "success" : "error";
		box.addChild(
			new Text(
				`${theme.fg(color, statusIcon(d.status))} ${theme.fg("accent", `subagent #${d.id}`)} ${theme.fg("dim", summary(d, d.elapsedMs))}`,
			),
		);
		box.addChild(new Text(theme.fg("muted", expanded ? d.task : oneLine(d.task, 120))));
		if (d.error) box.addChild(new Text(theme.fg("error", d.error)));
		let body = d.output;
		const lines = body.split("\n");
		if (!expanded && lines.length > COLLAPSED_LINES) {
			body = `${lines.slice(0, COLLAPSED_LINES).join("\n")}\n\n… ${lines.length - COLLAPSED_LINES} more lines`;
		}
		box.addChild(new Markdown(body, 0, 0, getMarkdownTheme()));
		if (expanded && d.sessionId) box.addChild(new Text(theme.fg("dim", `pi --session ${d.sessionId}`)));
		return box;
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Start a background subagent: a separate pi process with a fresh context that works on one task. " +
			"Returns at once. The subagent's final answer arrives later as a subagent-result message. " +
			"The subagent cannot see this conversation, so the task must be self-contained: " +
			"state the goal, relevant paths, constraints, and what to report back.",
		promptSnippet: "Start a background subagent for a self-contained task; its result arrives later as a message",
		promptGuidelines: [
			"Use subagent when the user asks to do something in a subagent or in the background.",
			"After you call subagent, do not wait, sleep, or poll for its result, and do not do the same work yourself. Continue with other requests or end your turn.",
		],
		parameters: Type.Object({
			task: Type.String({ description: "Self-contained task for the subagent" }),
			model: Type.Optional(
				Type.String({ description: "Model pattern, e.g. 'sonnet' or 'provider/id'. Default: the current model" }),
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (running().length >= MAX_RUNNING) {
				throw new Error(`${MAX_RUNNING} subagents already running. Wait for one to finish.`);
			}
			const run = start(params.task, ctx, params.model);
			return {
				content: [
					{
						type: "text",
						text: `Started subagent #${run.id} in the background${run.model ? ` (${run.model})` : ""}. Its result arrives as a message when it finishes.`,
					},
				],
				details: { id: run.id },
			};
		},
	});

	pi.registerCommand("subagent", {
		description: "Start a background subagent: /subagent <task>",
		handler: async (args, ctx) => {
			const task = args.trim();
			if (!task) {
				ctx.ui.notify("Usage: /subagent <task>", "warning");
				return;
			}
			if (running().length >= MAX_RUNNING) {
				ctx.ui.notify(`${MAX_RUNNING} subagents already running`, "warning");
				return;
			}
			const run = start(task, ctx);
			ctx.ui.notify(`Started subagent #${run.id}`, "info");
		},
	});

	pi.registerCommand("subagents", {
		description: "List subagents; pick a running one to stop it",
		handler: async (_args, ctx) => {
			if (runs.length === 0) {
				ctx.ui.notify("No subagents in this session", "info");
				return;
			}
			const now = Date.now();
			const labels = [...runs].reverse().map((r) => {
				const label = `${statusIcon(r.status)} #${r.id} ${summary(r, (r.endedAt ?? now) - r.startedAt)} — ${oneLine(r.task, 60)}`;
				return { label, run: r };
			});
			const choice = await ctx.ui.select(
				"Subagents",
				labels.map((l) => l.label),
			);
			const run = labels.find((l) => l.label === choice)?.run;
			if (!run) return;
			if (run.status === "running") {
				if (await ctx.ui.confirm(`Stop subagent #${run.id}?`, oneLine(run.task, 200))) stop(run);
			} else if (run.sessionId) {
				ctx.ui.notify(`Transcript: pi --session ${run.sessionId}`, "info");
			}
		},
	});
}
