/**
 * Todo Extension
 *
 * A task list for the model: the `todo` tool, a live panel above the editor,
 * and an interactive `/todos` overlay (↑/↓/j/k, enter, x, c).
 *
 * State lives in the session, not on disk. Each change appends a snapshot
 * entry, and session start, compaction, and tree navigation replay the last
 * snapshot on the branch. This also covers calls made from a codemode script,
 * whose tool results never land on the branch.
 *
 * Forked from @juicesharp/rpiv-todo (MIT, see LICENSE in this directory).
 * Dropped: i18n, the config file, the collapse shortcut, owner/metadata fields,
 * and per-session state partitions. The tool name and the snapshot shape stay
 * the same, so sessions written by rpiv-todo still replay.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	Text,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { type Static, type TUnsafe, Type } from "typebox";

const TOOL_NAME = "todo";
const WIDGET_KEY = "todo";
const STATE_ENTRY = "todo-state";
const LEGACY_STATE_ENTRY = "rpiv-todo-state";
// Panel rows, heading included. Ctrl+O (tools expanded) shows every task.
const MAX_LINES = 12;

const STATUSES = ["pending", "in_progress", "completed", "deleted"] as const;
const ACTIONS = ["create", "update", "list", "get", "delete", "clear"] as const;
type Status = (typeof STATUSES)[number];
type Action = (typeof ACTIONS)[number];

interface Task {
	id: number;
	subject: string;
	description?: string;
	activeForm?: string;
	status: Status;
	blockedBy?: number[];
}

interface State {
	tasks: Task[];
	nextId: number;
}

/** Snapshot persisted on every state change; the shape rpiv-todo wrote. */
interface Details {
	action: Action;
	params: Record<string, unknown>;
	tasks: Task[];
	nextId: number;
}

const TRANSITIONS: Record<Status, readonly Status[]> = {
	pending: ["in_progress", "completed", "deleted"],
	in_progress: ["pending", "completed", "deleted"],
	completed: ["pending", "deleted"],
	deleted: [],
};

// A plain `{ type: "string", enum }` schema: some providers reject anyOf/const unions.
function StringEnum<const T extends readonly string[]>(values: T, description: string): TUnsafe<T[number]> {
	return Type.Unsafe<T[number]>({ type: "string", enum: values, description });
}

const ACTIVE_FORM = "Present-continuous label shown while in_progress (e.g. 'writing tests')";

const CreateItem = Type.Object({
	subject: Type.String({ description: "Short imperative subject" }),
	description: Type.Optional(Type.String({ description: "Long-form detail" })),
	activeForm: Type.Optional(Type.String({ description: ACTIVE_FORM })),
	blockedBy: Type.Optional(
		Type.Array(Type.Number(), { description: "Existing task ids this task waits on (not ids in the same batch)" }),
	),
});

const Params = Type.Object({
	action: StringEnum(ACTIONS, "Operation: create, update, list, get, delete (tombstone), clear (reset all)"),
	id: Type.Optional(Type.Number({ description: "Task id (update, get, delete)" })),
	subject: Type.Optional(Type.String({ description: "Short imperative subject (create without tasks[], or update)" })),
	description: Type.Optional(Type.String({ description: "Long-form detail" })),
	activeForm: Type.Optional(Type.String({ description: ACTIVE_FORM })),
	status: Type.Optional(StringEnum(STATUSES, "Target status (update), or a filter (list)")),
	blockedBy: Type.Optional(Type.Array(Type.Number(), { description: "Initial dependencies (create)" })),
	addBlockedBy: Type.Optional(Type.Array(Type.Number(), { description: "Dependencies to add (update)" })),
	removeBlockedBy: Type.Optional(Type.Array(Type.Number(), { description: "Dependencies to remove (update)" })),
	includeDeleted: Type.Optional(Type.Boolean({ description: "list: include deleted tasks" })),
	tasks: Type.Optional(Type.Array(CreateItem, { description: "Batch create of independent tasks; replaces subject" })),
});
type Params = Static<typeof Params>;

const emptyState = (): State => ({ tasks: [], nextId: 1 });

/** Strip terminal control sequences, line breaks, and bidi controls from model text. */
function clean(value: string): string {
	return value
		.replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
		.replace(/(?:\u001b\]|\u009d)[^\u0007\u009c\u001b]*(?:\u0007|\u009c|\u001b\\)?/g, "")
		.replace(/\u001b./g, "")
		.replace(/[\u2028\u2029]/g, " ")
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) => (c === "\n" || c === "\r" || c === "\t" ? " " : ""))
		.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

const ids = (list: readonly number[]) => list.map((id) => `#${id}`).join(",");

function hasCycle(tasks: readonly Task[], taskId: number, blockedBy: readonly number[]): boolean {
	const edges = new Map(tasks.map((t) => [t.id, t.id === taskId ? blockedBy : (t.blockedBy ?? [])]));
	const visiting = new Set<number>();
	const done = new Set<number>();
	const visit = (node: number): boolean => {
		if (visiting.has(node)) return true;
		if (done.has(node)) return false;
		visiting.add(node);
		if ((edges.get(node) ?? []).some(visit)) return true;
		visiting.delete(node);
		done.add(node);
		return false;
	};
	return [...edges.keys()].some(visit);
}

function checkDeps(state: State, deps: readonly number[] | undefined, field: string): void {
	for (const dep of deps ?? []) {
		const task = state.tasks.find((t) => t.id === dep);
		if (!task) throw new Error(`${field}: #${dep} not found`);
		if (task.status === "deleted") throw new Error(`${field}: #${dep} is deleted`);
	}
}

function newTask(id: number, spec: Static<typeof CreateItem>): Task {
	if (!spec.subject?.trim()) throw new Error("subject required for create");
	const task: Task = { id, subject: spec.subject, status: "pending" };
	if (spec.description) task.description = spec.description;
	if (spec.activeForm) task.activeForm = spec.activeForm;
	if (spec.blockedBy?.length) task.blockedBy = [...spec.blockedBy];
	return task;
}

function listLine(t: Task): string {
	const form = t.status === "in_progress" && t.activeForm ? ` (${clean(t.activeForm)})` : "";
	const deps = t.blockedBy?.length ? ` ⛓ ${ids(t.blockedBy)}` : "";
	return `[${t.status}] #${t.id} ${clean(t.subject)}${form}${deps}`;
}

/** Apply one tool call. Throws on invalid input; `changed` marks calls to persist. */
function apply(state: State, p: Params): { state: State; text: string; changed: boolean } {
	const find = () => {
		if (p.id === undefined) throw new Error(`id required for ${p.action}`);
		const index = state.tasks.findIndex((t) => t.id === p.id);
		if (index === -1) throw new Error(`#${p.id} not found`);
		return { index, task: state.tasks[index] };
	};
	const replace = (index: number, task: Task): Task[] => state.tasks.map((t, i) => (i === index ? task : t));

	switch (p.action) {
		case "create": {
			if (p.tasks && p.subject !== undefined) throw new Error("create takes subject or tasks[], not both");
			if (p.tasks?.length === 0) throw new Error("tasks[] must be non-empty");
			const specs = p.tasks ?? [p as Static<typeof CreateItem>];
			const batchIds = new Set(specs.map((_, i) => state.nextId + i));
			for (const spec of specs) {
				const sibling = spec.blockedBy?.find((dep) => batchIds.has(dep));
				if (sibling !== undefined) {
					throw new Error(`blockedBy: #${sibling} is in this batch; create the prerequisite first`);
				}
				checkDeps(state, spec.blockedBy, "blockedBy");
			}
			const created = specs.map((spec, i) => newTask(state.nextId + i, spec));
			return {
				state: { tasks: [...state.tasks, ...created], nextId: state.nextId + created.length },
				text: created.map((t) => `Created #${t.id}: ${clean(t.subject)} (pending)`).join("\n"),
				changed: true,
			};
		}
		case "update": {
			const { index, task } = find();
			const fields = [p.subject, p.description, p.activeForm, p.status];
			if (fields.every((f) => f === undefined) && !p.addBlockedBy?.length && !p.removeBlockedBy?.length) {
				throw new Error(
					"update needs a field to change: status, subject, description, activeForm, addBlockedBy, or removeBlockedBy",
				);
			}
			if (p.status && p.status !== task.status && !TRANSITIONS[task.status].includes(p.status)) {
				throw new Error(`illegal transition ${task.status} → ${p.status}`);
			}
			let deps = (task.blockedBy ?? []).filter((dep) => !p.removeBlockedBy?.includes(dep));
			if (p.addBlockedBy?.length) {
				if (p.addBlockedBy.includes(task.id)) throw new Error(`cannot block #${task.id} on itself`);
				checkDeps(state, p.addBlockedBy, "addBlockedBy");
				deps = [...deps, ...p.addBlockedBy.filter((dep) => !deps.includes(dep))];
				if (hasCycle(state.tasks, task.id, deps)) throw new Error("addBlockedBy would create a cycle");
			}
			const updated: Task = {
				...task,
				...(p.subject !== undefined && { subject: p.subject }),
				...(p.description !== undefined && { description: p.description }),
				...(p.activeForm !== undefined && { activeForm: p.activeForm }),
				...(p.status !== undefined && { status: p.status }),
			};
			if (deps.length) updated.blockedBy = deps;
			else delete updated.blockedBy;
			if (JSON.stringify(updated) === JSON.stringify(task)) {
				return { state, text: `No change: #${task.id} already matches (status: ${task.status})`, changed: false };
			}
			const move = updated.status !== task.status ? ` (${task.status} → ${updated.status})` : "";
			return {
				state: { ...state, tasks: replace(index, updated) },
				text: `Updated #${task.id}${move}`,
				changed: true,
			};
		}
		case "delete": {
			const { index, task } = find();
			if (task.status === "deleted") throw new Error(`#${task.id} is already deleted`);
			return {
				state: { ...state, tasks: replace(index, { ...task, status: "deleted" }) },
				text: `Deleted #${task.id}: ${clean(task.subject)}`,
				changed: true,
			};
		}
		case "get": {
			const { task } = find();
			const blocks = state.tasks.filter((t) => t.blockedBy?.includes(task.id)).map((t) => t.id);
			const lines = [`#${task.id} [${task.status}] ${clean(task.subject)}`];
			if (task.description) lines.push(`  description: ${clean(task.description)}`);
			if (task.activeForm) lines.push(`  activeForm: ${clean(task.activeForm)}`);
			if (task.blockedBy?.length) lines.push(`  blockedBy: ${ids(task.blockedBy)}`);
			if (blocks.length) lines.push(`  blocks: ${ids(blocks)}`);
			return { state, text: lines.join("\n"), changed: false };
		}
		case "list": {
			const shown = state.tasks.filter(
				(t) => (p.includeDeleted || t.status !== "deleted") && (!p.status || t.status === p.status),
			);
			return { state, text: shown.length ? shown.map(listLine).join("\n") : "No tasks", changed: false };
		}
		case "clear":
			return { state: emptyState(), text: `Cleared ${state.tasks.length} tasks`, changed: true };
	}
}

function isTask(value: unknown): value is Task {
	const t = value as Partial<Task> | null;
	return (
		!!t &&
		Number.isSafeInteger(t.id) &&
		typeof t.subject === "string" &&
		STATUSES.includes(t.status as Status) &&
		(t.blockedBy === undefined || (Array.isArray(t.blockedBy) && t.blockedBy.every(Number.isSafeInteger)))
	);
}

function asState(value: unknown): State | undefined {
	const d = value as Partial<Details> | null;
	if (!d || !Array.isArray(d.tasks) || !d.tasks.every(isTask) || !Number.isSafeInteger(d.nextId)) return undefined;
	return { tasks: d.tasks.map((t) => ({ ...t })), nextId: d.nextId as number };
}

/** Last snapshot on the branch. State entries win over tool results once present. */
function replay(ctx: ExtensionContext): State {
	let fromEntries: State | undefined;
	let fromResults: State | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && (entry.customType === STATE_ENTRY || entry.customType === LEGACY_STATE_ENTRY)) {
			fromEntries = asState(entry.data) ?? fromEntries;
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === TOOL_NAME) {
			fromResults = asState(entry.message.details) ?? fromResults;
		}
	}
	return fromEntries ?? fromResults ?? emptyState();
}

/** Some tool-call parsers send nested arrays and objects as JSON strings. */
function decodeArgs(args: unknown): Params {
	const parse = (v: unknown) => {
		if (typeof v !== "string") return v;
		try {
			return JSON.parse(v);
		} catch {
			return v;
		}
	};
	const a = args as Record<string, unknown> | null;
	if (!a || a.tasks === undefined) return args as Params;
	const tasks = parse(a.tasks);
	return (Array.isArray(tasks) ? { ...a, tasks: tasks.map(parse) } : a) as Params;
}

function glyph(status: Status, theme: Theme): string {
	switch (status) {
		case "pending":
			return theme.fg("dim", "○");
		case "in_progress":
			return theme.fg("warning", "◐");
		case "completed":
			return theme.fg("success", "✓");
		case "deleted":
			return theme.fg("error", "✗");
	}
}

function panelLine(t: Task, theme: Theme, showId: boolean): string {
	const color = t.status === "in_progress" ? "accent" : t.status === "pending" ? "text" : "muted";
	let subject = theme.fg(color, clean(t.subject));
	if (t.status === "completed") subject = theme.strikethrough(subject);
	let line = glyph(t.status, theme);
	if (showId) line += ` ${theme.fg("dim", `#${t.id}`)}`;
	line += ` ${subject}`;
	if (t.status === "in_progress" && t.activeForm) line += ` ${theme.fg("muted", `(${clean(t.activeForm)})`)}`;
	if (t.blockedBy?.length) line += ` ${theme.fg("muted", `⛓ ${ids(t.blockedBy)}`)}`;
	return line;
}

/** Fit tasks into `budget` rows: drop completed tasks first, then cut the tail. */
function layout(tasks: readonly Task[], budget: number): { shown: Task[]; hidden: string[] } {
	if (tasks.length <= budget) return { shown: [...tasks], hidden: [] };
	const slots = budget - 1; // one row for the "+N more" summary
	const open = tasks.filter((t) => t.status !== "completed");
	const completed = tasks.length - open.length;
	if (open.length > slots) {
		const cut = open.length - slots;
		const hidden = [...(completed ? [`${completed} completed`] : []), `${cut} open`];
		return { shown: open.slice(0, slots), hidden };
	}
	const keep = new Set(open);
	for (const t of tasks) if (keep.size < slots && t.status === "completed") keep.add(t);
	return { shown: tasks.filter((t) => keep.has(t)), hidden: [`${tasks.length - keep.size} completed`] };
}

export default function (pi: ExtensionAPI) {
	let state = emptyState();
	let ui: ExtensionContext["ui"] | undefined;
	let tui: TUI | undefined;
	let mounted = false;
	// Completed tasks stay on the panel for the turn that completed them.
	const shownCompleted = new Set<number>();
	const hiddenCompleted = new Set<number>();

	const panelTasks = () =>
		state.tasks.filter((t) => t.status !== "deleted" && !(t.status === "completed" && hiddenCompleted.has(t.id)));

	const render = (theme: Theme, width: number): string[] => {
		const tasks = panelTasks();
		if (tasks.length === 0) return [];
		const fit = (line: string) => truncateToWidth(line, width, "…");
		const done = tasks.filter((t) => t.status === "completed").length;
		const active = done < tasks.length;
		const color = active ? "accent" : "dim";
		const lines = [fit(theme.fg(color, `${active ? "●" : "○"} Todos (${done}/${tasks.length})`))];
		const budget = ui?.getToolsExpanded?.() ? tasks.length : MAX_LINES - 1;
		const { shown, hidden } = layout(tasks, budget);
		const showIds = tasks.some((t) => t.blockedBy?.length);
		for (const t of shown) {
			if (t.status === "completed") shownCompleted.add(t.id);
			lines.push(fit(`${theme.fg("dim", "├─")} ${panelLine(t, theme, showIds)}`));
		}
		if (hidden.length) {
			const count = tasks.length - shown.length;
			lines.push(fit(`${theme.fg("dim", "└─")} ${theme.fg("dim", `+${count} more (${hidden.join(", ")})`)}`));
		} else {
			lines[lines.length - 1] = lines[lines.length - 1].replace("├─", "└─");
		}
		lines.push(""); // keep the panel off the editor border
		return lines;
	};

	const refresh = () => {
		if (!ui) return;
		if (panelTasks().length === 0) {
			if (mounted) ui.setWidget(WIDGET_KEY, undefined);
			mounted = false;
			tui = undefined;
			return;
		}
		if (mounted) {
			tui?.requestRender();
			return;
		}
		const host = ui;
		host.setWidget(
			WIDGET_KEY,
			(t, theme) => {
				tui = t;
				return { render: (width: number) => render(host.theme ?? theme, width), invalidate: () => {} };
			},
			{ placement: "aboveEditor" },
		);
		mounted = true;
	};

	const load = (ctx: ExtensionContext) => {
		state = replay(ctx);
		shownCompleted.clear();
		hiddenCompleted.clear();
		if (ctx.hasUI) refresh();
	};

	/** Single write path for tool calls and the /todos overlay: apply, persist, refresh. Throws on invalid input. */
	const mutate = (params: Params): { text: string; details: Details } => {
		const result = apply(state, params);
		state = result.state;
		if (params.action === "clear") {
			shownCompleted.clear();
			hiddenCompleted.clear();
		}
		// A reopened task completed again earns its turn on the panel again.
		if (params.action === "update" && params.status === "completed" && params.id !== undefined) {
			hiddenCompleted.delete(params.id);
		}
		const details: Details = { action: params.action, params, tasks: state.tasks, nextId: state.nextId };
		// Codemode calls never land as a toolResult on the branch, so persist explicitly.
		if (result.changed) pi.appendEntry(STATE_ENTRY, details);
		refresh();
		return { text: result.text, details };
	};

	pi.on("session_start", (_event, ctx) => {
		ui = ctx.hasUI ? ctx.ui : undefined;
		mounted = false;
		tui = undefined;
		load(ctx);
	});
	pi.on("session_compact", (_event, ctx) => load(ctx));
	pi.on("session_tree", (_event, ctx) => load(ctx));
	pi.on("session_shutdown", () => {
		ui = undefined;
		mounted = false;
		tui = undefined;
	});
	pi.on("agent_start", () => {
		if (shownCompleted.size === 0) return;
		for (const id of shownCompleted) hiddenCompleted.add(id);
		shownCompleted.clear();
		refresh();
	});

	pi.registerTool({
		name: TOOL_NAME,
		label: "Todo",
		description:
			"Manage a task list for multi-step work. Actions: create (one task, or several independent ones via tasks[]), " +
			"update, list, get, delete (tombstone), clear. Status: pending → in_progress → completed, and completed → pending to reopen, plus deleted.",
		promptSnippet: "Manage a task list to track multi-step progress",
		promptGuidelines: [
			"Use todo for work with 3 or more steps, or when the user gives a list of tasks. Skip todo for one trivial task or a conversation.",
			"With todo, mark a task in_progress before you start it and completed as soon as it is done. Keep one task in_progress at a time. Do not mark a task completed while tests fail or work is partial; add a task for the blocker.",
			'To change a todo status, call update with id and status, e.g. {"action":"update","id":3,"status":"completed"}. Pass activeForm with in_progress.',
			"For todo dependencies, pass blockedBy on create, and addBlockedBy or removeBlockedBy on update. Items in one tasks[] batch cannot depend on each other.",
		],
		parameters: Params,
		prepareArguments: decodeArgs,

		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const { text, details } = mutate(params);
			return { content: [{ type: "text", text }], details };
		},

		renderCall(args, theme) {
			const a = args as Partial<Params>;
			let text = theme.fg("toolTitle", theme.bold("todo "));
			if (a.action) text += theme.fg("muted", a.action);
			if (a.action === "create" && a.subject) text += ` ${theme.fg("dim", clean(a.subject))}`;
			else if (a.action === "create" && Array.isArray(a.tasks)) text += ` ${theme.fg("dim", `${a.tasks.length} tasks`)}`;
			else if (a.id !== undefined) {
				const subject = state.tasks.find((t) => t.id === a.id)?.subject;
				text += ` ${theme.fg("accent", subject ? clean(subject) : `#${a.id}`)}`;
				if (a.status) text += ` ${theme.fg("muted", `→ ${a.status}`)}`;
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme, context) {
			if (context?.isError) {
				const message = result.content.find((c) => c.type === "text")?.text ?? "";
				return new Text(theme.fg("error", `✗ ${clean(message.split("\n")[0])}`), 0, 0);
			}
			return new Text(theme.fg("success", "✓"), 0, 0);
		},
	});

	pi.registerCommand("todos", {
		description: "Show the todo list (↑/↓/j/k move, enter cycle status, shift+enter complete, n new, x delete, c clear all; plain printout outside the TUI)",
		handler: async (_args, ctx) => {
			const visible = state.tasks.filter((t) => t.status !== "deleted");
			if (ctx.mode !== "tui") {
				// notify is a no-op in print mode.
				const report = (text: string) => (ctx.hasUI ? ctx.ui.notify(text, "info") : console.error(text));
				if (visible.length === 0) {
					report("No todos yet. Ask the agent to add some!");
					return;
				}
				const groups: Array<[string, Status, string]> = [
					["In Progress", "in_progress", "◐"],
					["Pending", "pending", "○"],
					["Completed", "completed", "✓"],
				];
				const done = visible.filter((t) => t.status === "completed").length;
				const lines = [`${done}/${visible.length} completed`];
				for (const [title, status, mark] of groups) {
					const tasks = visible.filter((t) => t.status === status);
					if (tasks.length === 0) continue;
					lines.push(`── ${title} ──`);
					for (const t of tasks) {
						const form = status === "in_progress" && t.activeForm ? ` (${clean(t.activeForm)})` : "";
						const deps = t.blockedBy?.length ? `  ⛓ ${ids(t.blockedBy)}` : "";
						lines.push(`  ${mark} #${t.id} ${clean(t.subject)}${form}${deps}`);
					}
				}
				report(lines.join("\n"));
				return;
			}
			await ctx.ui.custom<void>((tui, theme, kb, close) => {
				let cursor = 0;
				let confirmingClear = false;
				let creating = false;
				let draft = "";
				let error: string | undefined;
				let cachedWidth: number | undefined;
				let cachedLines: string[] | undefined;
				// Mouse geometry, recorded on each render: local y of each task row and of the buttons line.
				let rowY: number[] = [];
				let buttonsY = -1;
				let buttons: { x0: number; x1: number; action: "clear" | "close" | "yes" | "no" }[] = [];
				const invalidate = () => {
					cachedWidth = undefined;
					cachedLines = undefined;
				};
				const del = (id: number) => {
					try {
						mutate({ action: "delete", id });
					} catch (e) {
						error = e instanceof Error ? e.message : String(e);
					}
					const remaining = state.tasks.filter((t) => t.status !== "deleted");
					if (cursor >= remaining.length) cursor = Math.max(0, remaining.length - 1);
				};
				const cycleStatus = (task: Task) => {
					const next =
						task.status === "pending" ? "in_progress" : task.status === "in_progress" ? "completed" : "pending";
					try {
						mutate({ action: "update", id: task.id, status: next });
					} catch (e) {
						error = e instanceof Error ? e.message : String(e);
					}
				};
				const clearAll = () => {
					confirmingClear = false;
					try {
						mutate({ action: "clear" });
					} catch (e) {
						error = e instanceof Error ? e.message : String(e);
					}
					cursor = 0;
				};
				const completeTask = (task: Task) => {
					if (task.status === "completed") return;
					try {
						mutate({ action: "update", id: task.id, status: "completed" });
					} catch (e) {
						error = e instanceof Error ? e.message : String(e);
					}
				};
				return {
					invalidate,
					render(width: number): string[] {
						if (cachedLines && cachedWidth === width) return cachedLines;
						const tasks = state.tasks.filter((t) => t.status !== "deleted");
						const fit = (line: string) => truncateToWidth(line, width, "…");
						const done = tasks.filter((t) => t.status === "completed").length;
						const lines = [fit(theme.fg("accent", ` Todos (${done}/${tasks.length})`)), ""];
						if (tasks.length === 0) {
							lines.push(fit(theme.fg("dim", "  No tasks. Press n to create one.")));
							rowY = [];
						} else {
							rowY = tasks.map((_, i) => lines.length + i);
							tasks.forEach((t, i) => {
								const mark = i === cursor ? theme.fg("accent", "❯") : " ";
								const content = `${mark} ${panelLine(t, theme, true)}`;
								const pad = Math.max(1, width - 2 - visibleWidth(content));
								lines.push(fit(`${content}${" ".repeat(pad)}${theme.fg("dim", "✕")}`));
							});
						}
						lines.push("");
						if (creating) {
							lines.push(fit(theme.fg("accent", `❯ New todo: ${draft}█`)));
						} else if (confirmingClear) {
							lines.push(fit(theme.fg("warning", `Clear all ${tasks.length} tasks? (y/n)`)));
						} else if (error) {
							lines.push(fit(theme.fg("error", error)));
						} else {
							lines.push(
								fit(theme.fg("dim", "↑/↓/j/k move · enter advance · ⇧enter complete · n new · x delete · c clear all · q/esc close")),
							);
						}
						const left = confirmingClear
							? { label: "[ yes ]", action: "yes" as const }
							: { label: "[ clear all ]", action: "clear" as const };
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
						error = undefined;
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
						if (creating) {
							if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
								creating = false;
								draft = "";
							} else if (matchesKey(data, "backspace")) {
								draft = [...draft].slice(0, -1).join("");
							} else if (kb.matches(data, "tui.select.confirm")) {
								const subject = draft.trim();
								creating = false;
								draft = "";
								if (subject) {
									try {
										mutate({ action: "create", subject });
										cursor = state.tasks.filter((t) => t.status !== "deleted").length - 1;
									} catch (e) {
										error = e instanceof Error ? e.message : String(e);
									}
								}
							} else if ([...data].every((c) => c >= " " && c !== "\x7f")) {
								draft += data;
							}
							// Other keys leave the draft untouched.
							invalidate();
							tui.requestRender();
							return;
						}
						if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c") || matchesKey(data, "q")) {
							close();
							return;
						}
						if (matchesKey(data, "n")) {
							creating = true;
							draft = "";
							invalidate();
							tui.requestRender();
							return;
						}
						const tasks = state.tasks.filter((t) => t.status !== "deleted");
						if (tasks.length === 0) return;
						if (kb.matches(data, "tui.select.up") || matchesKey(data, "k")) {
							cursor = (cursor - 1 + tasks.length) % tasks.length;
						} else if (kb.matches(data, "tui.select.down") || matchesKey(data, "j")) {
							cursor = (cursor + 1) % tasks.length;
						} else if (kb.matches(data, "tui.select.confirm")) {
							cycleStatus(tasks[cursor]);
						} else if (matchesKey(data, "shift+enter")) {
							completeTask(tasks[cursor]);
						} else if (matchesKey(data, "x")) {
							del(tasks[cursor].id);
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
						const tasks = state.tasks.filter((t) => t.status !== "deleted");
						if (event.y === buttonsY) {
							const hit = buttons.find((b) => event.x >= b.x0 && event.x <= b.x1);
							if (hit) {
								error = undefined;
								if (hit.action === "close") {
									close();
									return { handled: true };
								}
								if (hit.action === "yes") clearAll();
								else if (hit.action === "no") confirmingClear = false;
								else if (tasks.length > 0) confirmingClear = true;
								invalidate();
								tui.requestRender();
								return { handled: true };
							}
						}
						// Like unmatched keys: other clicks do not dismiss the confirmation or the input.
						if (confirmingClear || creating) return { handled: true };
						const row = rowY.indexOf(event.y);
						if (row !== -1 && tasks[row]) {
							error = undefined;
							if (event.x >= event.width - 2) del(tasks[row].id);
							else if (event.clickCount === 2) cycleStatus(tasks[row]);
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
}
