/**
 * Ask User Question Extension
 *
 * Tool `ask_user_question`: the model asks 1-4 multiple-choice questions in one
 * dialog instead of guessing. Same schema as Claude Code's AskUserQuestion and
 * @juicesharp/rpiv-ask-user-question, so models already know how to call it.
 *
 * - Every question gets a "Type something." row for a free-text answer.
 * - multiSelect questions use checkboxes; options can carry a markdown preview.
 * - Answering the last open question submits; Esc declines the whole dialog.
 * - RPC hosts get plain select/input dialogs; print and JSON runs (for example
 *   subagents) do not see the tool at all.
 *
 * Builds on pi's examples/extensions/questionnaire.ts.
 */

import { getMarkdownTheme, getSelectListTheme, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
	decodePrintableKey,
	Editor,
	Key,
	Markdown,
	matchesKey,
	Text,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";

const TOOL_NAME = "ask_user_question";
const CUSTOM_LABEL = "Type something.";
const RESERVED_LABELS = new Set(["other", CUSTOM_LABEL.toLowerCase()]);
const SIDE_BY_SIDE_MIN_WIDTH = 100;
const MAX_PREVIEW_LINES = 24;

const OptionSchema = Type.Object({
	label: Type.String({ maxLength: 60, description: "Concise choice text (1-5 words, max 60 characters)" }),
	description: Type.String({ description: "What the choice means or what it costs" }),
	preview: Type.Optional(
		Type.String({ description: "Markdown shown next to the options when this one is focused (single-select only)" }),
	),
});

const QuestionSchema = Type.Object({
	question: Type.String({ description: "The full question, ending with a question mark" }),
	header: Type.String({ maxLength: 16, description: 'Short tab label, max 16 characters, e.g. "Auth method"' }),
	options: Type.Array(OptionSchema, {
		minItems: 2,
		maxItems: 4,
		description: `2-4 distinct choices. Do not add "Other" or "${CUSTOM_LABEL}": the dialog adds a free-text row`,
	}),
	multiSelect: Type.Optional(Type.Boolean({ description: "Allow several options (default false)" })),
});

const ParamsSchema = Type.Object({
	questions: Type.Array(QuestionSchema, { minItems: 1, maxItems: 4, description: "1-4 questions" }),
});

type Question = Static<typeof QuestionSchema>;
type Params = Static<typeof ParamsSchema>;

interface Answer {
	selected: string[];
	custom?: string;
}

interface QuestionAnswer extends Answer {
	header: string;
	question: string;
}

interface Details {
	cancelled: boolean;
	answers: QuestionAnswer[];
}

// Some models emit a lone CR inside strings; it moves the terminal cursor.
const clean = (text: string) => text.replace(/\r\n/g, "\n").replace(/\r/g, "");

function normalize(params: Params): Question[] {
	return params.questions.map((q) => ({
		...q,
		question: clean(q.question),
		header: clean(q.header),
		options: q.options.map((o) => ({
			label: clean(o.label).trim(),
			description: clean(o.description),
			preview: o.preview === undefined ? undefined : clean(o.preview),
		})),
	}));
}

function validate(questions: Question[]): string | undefined {
	const texts = new Set<string>();
	for (const q of questions) {
		if (texts.has(q.question)) return `Duplicate question: "${q.question}". Ask each question once.`;
		texts.add(q.question);
		const labels = new Set<string>();
		for (const o of q.options) {
			const key = o.label.toLowerCase();
			if (RESERVED_LABELS.has(key)) {
				return `Option "${o.label}" is reserved: the dialog already adds a "${CUSTOM_LABEL}" row. Remove it and retry.`;
			}
			if (labels.has(key)) return `Duplicate option "${o.label}" in "${q.question}". Make labels distinct.`;
			labels.add(key);
		}
	}
	return undefined;
}

function answerText(a: Answer): string {
	const parts = [...a.selected];
	if (a.custom) parts.push(`wrote: ${JSON.stringify(a.custom)}`);
	return parts.join(", ");
}

function formatForModel(details: Details): string {
	if (details.cancelled) return "User declined to answer the questions.";
	const lines = details.answers.map((a) => `- ${JSON.stringify(a.question)} → ${answerText(a)}`);
	return `User answered:\n${lines.join("\n")}`;
}

// --- TUI dialog --------------------------------------------------------------

function previewBox(markdown: Markdown, boxWidth: number, theme: Theme): string[] {
	const width = Math.max(5, boxWidth);
	const inner = width - 4;
	let body = markdown.render(inner);
	if (body.length > MAX_PREVIEW_LINES) {
		const more = body.length - MAX_PREVIEW_LINES + 1;
		body = [...body.slice(0, MAX_PREVIEW_LINES - 1), theme.fg("dim", `… ${more} more lines`)];
	}
	const border = (s: string) => theme.fg("border", s);
	return [
		border(`┌${"─".repeat(width - 2)}┐`),
		...body.map((line) => {
			const fitted = truncateToWidth(line, inner);
			return `${border("│")} ${fitted}${" ".repeat(Math.max(0, inner - visibleWidth(fitted)))} ${border("│")}`;
		}),
		border(`└${"─".repeat(width - 2)}┘`),
	];
}

function showDialog(
	ctx: ExtensionContext,
	questions: Question[],
	signal: AbortSignal | undefined,
): Promise<(Answer | undefined)[] | undefined> {
	return ctx.ui.custom<(Answer | undefined)[] | undefined>(
		(tui, theme, keybindings, done) => {
			const multi = questions.length > 1;
			const answers: (Answer | undefined)[] = questions.map(() => undefined);
			const cursors = questions.map(() => 0);
			const checked = questions.map(() => new Set<number>());
			const drafts: (string | undefined)[] = questions.map(() => undefined);
			let tab = 0;
			let editing = false;
			let finished = false;
			let previews = new Map<string, Markdown>();

			const editor = new Editor(tui, { borderColor: (s) => theme.fg("accent", s), selectList: getSelectListTheme() });

			const finish = (result: (Answer | undefined)[] | undefined) => {
				if (finished) return;
				finished = true;
				signal?.removeEventListener("abort", onAbort);
				done(result);
			};
			const onAbort = () => finish(undefined);
			signal?.addEventListener("abort", onAbort, { once: true });

			const refresh = () => tui.requestRender();
			const question = () => questions[tab];
			const customRow = () => question().options.length;

			const selectedLabels = (q: number) =>
				[...checked[q]].sort((a, b) => a - b).map((i) => questions[q].options[i].label);

			const commit = (answer: Answer) => {
				answers[tab] = answer;
				editing = false;
				const next = questions.findIndex((_, i) => answers[(tab + i) % questions.length] === undefined);
				if (next === -1) return finish(answers);
				tab = (tab + next) % questions.length;
				refresh();
			};

			const startEditing = () => {
				editing = true;
				editor.setText(drafts[tab] ?? answers[tab]?.custom ?? "");
				refresh();
			};

			editor.onSubmit = (text) => {
				const custom = text.trim();
				if (!custom) return;
				drafts[tab] = undefined;
				commit({ selected: question().multiSelect ? selectedLabels(tab) : [], custom });
			};

			const activate = (row: number) => {
				const q = question();
				if (row === customRow()) return startEditing();
				if (!q.multiSelect) return commit({ selected: [q.options[row].label] });
				if (checked[tab].size === 0) checked[tab].add(row);
				commit({ selected: selectedLabels(tab), custom: answers[tab]?.custom });
			};

			const toggle = (row: number) => {
				if (checked[tab].has(row)) checked[tab].delete(row);
				else checked[tab].add(row);
			};

			const handleInput = (data: string) => {
				if (editing) {
					if (matchesKey(data, Key.escape)) {
						drafts[tab] = editor.getText();
						editing = false;
						refresh();
						return;
					}
					editor.handleInput(data);
					refresh();
					return;
				}

				const q = question();
				const rows = q.options.length + 1;
				if (keybindings.matches(data, "tui.select.cancel")) return finish(undefined);
				if (multi && (matchesKey(data, Key.tab) || matchesKey(data, Key.right))) {
					tab = (tab + 1) % questions.length;
				} else if (multi && (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left))) {
					tab = (tab - 1 + questions.length) % questions.length;
				} else if (keybindings.matches(data, "tui.select.up")) {
					cursors[tab] = (cursors[tab] - 1 + rows) % rows;
				} else if (keybindings.matches(data, "tui.select.down")) {
					cursors[tab] = (cursors[tab] + 1) % rows;
				} else if (keybindings.matches(data, "tui.select.confirm")) {
					return activate(cursors[tab]);
				} else if (q.multiSelect && matchesKey(data, Key.space) && cursors[tab] < q.options.length) {
					toggle(cursors[tab]);
				} else {
					const digit = Number(decodePrintableKey(data) ?? data);
					if (!Number.isInteger(digit) || digit < 1 || digit > rows) return;
					cursors[tab] = digit - 1;
					if (q.multiSelect && digit - 1 < q.options.length) toggle(digit - 1);
					else return activate(digit - 1);
				}
				refresh();
			};

			const wrap = (text: string, width: number, indent = 0): string[] => {
				const pad = " ".repeat(indent);
				return wrapTextWithAnsi(text, Math.max(1, width - indent)).map((line) => pad + line);
			};

			const renderOptions = (width: number): string[] => {
				const q = question();
				const lines: string[] = [];
				const rows = [...q.options.map((o) => o.label), CUSTOM_LABEL];
				rows.forEach((label, i) => {
					const focused = i === cursors[tab];
					const isCustom = i === customRow();
					const pointer = focused ? theme.fg("accent", "> ") : "  ";
					let box = "";
					if (q.multiSelect && !isCustom) box = checked[tab].has(i) ? "[x] " : "[ ] ";
					let text = `${i + 1}. ${box}${label}`;
					const custom = answers[tab]?.custom;
					if (isCustom && custom && !editing) text += ` ${theme.fg("muted", JSON.stringify(custom.split("\n")[0]))}`;
					if (!q.multiSelect && !isCustom && answers[tab]?.selected[0] === label) text += theme.fg("success", " ✓");
					const color = focused || (isCustom && editing) ? "accent" : isCustom ? "muted" : "text";
					lines.push(...wrap(pointer + theme.fg(color, text), width));
					if (!isCustom) lines.push(...wrap(theme.fg("muted", q.options[i].description), width, 5));
				});
				return lines;
			};

			const focusedPreview = (): Markdown | undefined => {
				const q = question();
				const option = q.multiSelect ? undefined : q.options[cursors[tab]];
				if (!option?.preview) return undefined;
				const key = `${tab}:${cursors[tab]}`;
				let md = previews.get(key);
				if (!md) {
					md = new Markdown(option.preview, 0, 0, getMarkdownTheme());
					previews.set(key, md);
				}
				return md;
			};

			const render = (width: number): string[] => {
				const q = question();
				const lines: string[] = [theme.fg("accent", "─".repeat(width))];

				if (multi) {
					const tabs = questions.map((qq, i) => {
						const label = ` ${answers[i] ? "■" : "□"} ${qq.header} `;
						if (i === tab) return theme.bg("selectedBg", theme.fg("text", label));
						return theme.fg(answers[i] ? "success" : "muted", label);
					});
					lines.push(...wrap(tabs.join(" "), width, 1));
				} else {
					lines.push(` ${theme.fg("accent", theme.bold(q.header))}`);
				}
				lines.push("", ...wrap(theme.bold(q.question), width, 1), "");

				const preview = focusedPreview();
				const hasPreviews = !q.multiSelect && q.options.some((o) => o.preview);
				if (hasPreviews && width >= SIDE_BY_SIDE_MIN_WIDTH) {
					const leftWidth = Math.min(50, Math.floor(width * 0.4));
					const left = renderOptions(leftWidth);
					const right = preview ? previewBox(preview, width - leftWidth - 2, theme) : [];
					for (let i = 0; i < Math.max(left.length, right.length); i++) {
						const l = truncateToWidth(left[i] ?? "", leftWidth);
						lines.push(`${l}${" ".repeat(leftWidth - visibleWidth(l) + 2)}${right[i] ?? ""}`);
					}
				} else {
					lines.push(...renderOptions(width));
					if (preview) lines.push("", ...previewBox(preview, width, theme));
				}

				if (editing) {
					lines.push("", ...editor.render(width));
				}

				const hints = editing
					? "enter submit • shift+enter new line • esc back"
					: [
							multi ? "tab/←→ question" : "",
							"↑↓ move",
							q.multiSelect ? "space toggle • enter confirm" : "enter select",
							`1-${q.options.length + 1} pick`,
							"esc decline",
						]
							.filter(Boolean)
							.join(" • ");
				lines.push("", ...wrap(theme.fg("dim", hints), width, 1), theme.fg("accent", "─".repeat(width)));
				return lines.map((line) => truncateToWidth(line, width));
			};

			return {
				render,
				handleInput,
				invalidate: () => {
					previews = new Map();
					editor.invalidate();
				},
				get focused() {
					return editor.focused;
				},
				set focused(value: boolean) {
					editor.focused = value;
				},
			};
		},
		{ blocked: { kind: "question", message: "Waiting for your answer" } },
	);
}

// --- RPC fallback: plain select/input dialogs --------------------------------

async function askWithDialogs(
	ctx: ExtensionContext,
	questions: Question[],
	signal: AbortSignal | undefined,
): Promise<Answer[] | undefined> {
	const answers: Answer[] = [];
	for (const q of questions) {
		const title = `${q.header}: ${q.question}`;
		const labels = q.options.map((o) => o.label);
		const checked = new Set<string>();
		for (;;) {
			const items = q.multiSelect
				? [...labels.map((l) => `${checked.has(l) ? "[x]" : "[ ]"} ${l}`), CUSTOM_LABEL, "Done"]
				: [...labels, CUSTOM_LABEL];
			const choice = await ctx.ui.select(title, items, { signal });
			if (choice === undefined) return undefined;
			const index = items.indexOf(choice);
			const selected = () => labels.filter((l) => checked.has(l));
			if (choice === CUSTOM_LABEL) {
				const custom = (await ctx.ui.input(title, "Your answer", { signal }))?.trim();
				if (!custom) return undefined;
				answers.push({ selected: q.multiSelect ? selected() : [], custom });
				break;
			}
			if (!q.multiSelect) {
				answers.push({ selected: [labels[index]] });
				break;
			}
			if (choice === "Done") {
				answers.push({ selected: selected() });
				break;
			}
			const label = labels[index];
			if (checked.has(label)) checked.delete(label);
			else checked.add(label);
		}
	}
	return answers;
}

// --- Extension -----------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	// Pi runs tool calls in parallel, but only one inline dialog can show at a time.
	let queue: Promise<unknown> = Promise.resolve();
	const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
		const run = queue.then(fn);
		queue = run.catch(() => undefined);
		return run;
	};

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) pi.setActiveTools(pi.getActiveTools().filter((name) => name !== TOOL_NAME));
	});

	pi.registerTool({
		name: TOOL_NAME,
		label: "Ask User Question",
		description:
			"Ask the user 1-4 multiple-choice questions in one dialog, to gather preferences, clarify ambiguous instructions, or decide between approaches. " +
			`Every question also gets a "${CUSTOM_LABEL}" row for a free-text answer, and the user can decline with Esc. ` +
			"Use options[].preview (markdown: code, config, ASCII mockup) only when the user must compare concrete artifacts; previews show for single-select questions only.",
		promptSnippet: "Ask the user up to 4 structured questions (2-4 options each) when requirements are ambiguous",
		promptGuidelines: [
			"Use ask_user_question when the request is underspecified and you cannot proceed without a decision from the user. Put all questions (up to 4) in one call; do not call ask_user_question back-to-back.",
			`Give each ask_user_question question 2-4 options, each with a short label (1-5 words) and a description of its trade-off. Put a recommended option first and end its label with "(Recommended)". Do not add "Other" or "${CUSTOM_LABEL}" options: the dialog adds a free-text row.`,
			"Set multiSelect: true in ask_user_question when several options can apply together.",
		],
		parameters: ParamsSchema,

		// Some providers send the nested array as a JSON string.
		prepareArguments(args) {
			const input = args as { questions?: unknown };
			if (typeof input?.questions === "string") {
				try {
					return { ...input, questions: JSON.parse(input.questions) } as Params;
				} catch {
					// Leave it to schema validation to report.
				}
			}
			return args as Params;
		},

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!ctx.hasUI) throw new Error("No interactive UI in this session. Ask the user in plain text instead.");
			const questions = normalize(params);
			const problem = validate(questions);
			if (problem) throw new Error(problem);

			const answers = await serialized(() => {
				if (ctx.mode !== "tui") return askWithDialogs(ctx, questions, signal);
				// BEL: the terminal decides how to alert, e.g. a badge on a background tab.
				if (process.stdout.isTTY) process.stdout.write("\x07");
				return showDialog(ctx, questions, signal);
			});
			const details: Details = {
				cancelled: !answers,
				answers: answers
					? questions.map((q, i) => ({ header: q.header, question: q.question, ...(answers[i] ?? { selected: [] }) }))
					: [],
			};
			return { content: [{ type: "text", text: formatForModel(details) }], details };
		},

		renderCall(args, theme) {
			// Arguments may be partial while the call streams in.
			const headers = (args.questions ?? []).map((q) => q?.header).filter(Boolean);
			let text = theme.fg("toolTitle", theme.bold("ask_user_question"));
			if (headers.length > 0) text += ` ${theme.fg("muted", headers.join(" · "))}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme) {
			const details = result.details as Details | undefined;
			if (!details) {
				const first = result.content[0];
				return new Text(first?.type === "text" ? first.text : "", 0, 0);
			}
			if (details.cancelled) return new Text(theme.fg("warning", "✗ Declined"), 0, 0);
			const lines = details.answers.map(
				(a) => `${theme.fg("success", "✓")} ${theme.fg("accent", a.header)}: ${answerText(a)}`,
			);
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}
