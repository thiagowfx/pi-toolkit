/**
 * A column of marks at the right edge of the transcript, one per user message
 * ("─") and per assistant answer ("·"). Hover the marks to open them into a
 * list of the messages; click a row to scroll to that message. The row of the
 * message in view is heavier. `/minimap` hides or shows the column;
 * `/minimap on` and `/minimap off` set it. The choice persists in the session.
 *
 * An assistant message with tool calls emits no marker in pi, so only
 * tool-free answers (the last answer of a turn) get a mark.
 *
 * Fullscreen TUI only: in regular mode the terminal owns the scrollback.
 */

import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type OverlayHandle,
	type OverlayOptions,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";

const MARKS_WIDTH = 2;
const LIST_MAX_WIDTH = 60;
const MAX_MARKS = 10;
const MESSAGE_START = "\x1b]133;A\x07";
const MESSAGE_END = "\x1b]133;B\x07";
const MOUSE_SEQUENCE = /^\x1b\[<\d+;(\d+);(\d+)[Mm]$/;
const FOCUS_OUT = "\x1b[O";
const STATE_ENTRY_TYPE = "minimap";
const WORDS = ["on", "off"];

interface Box {
	rect: { y: number; height: number };
	scrollView?: unknown;
	scrollContentLines?: readonly string[];
	children: Box[];
}

interface ScrollView {
	scrollTop: number;
	isFollowingEnd: boolean;
	scrollTo(row: number): void;
}

interface Message {
	row: number;
	text: string;
	kind: "user" | "assistant";
}

// pi-tui has no public API for these. The members are private, so each access
// tolerates their absence: a changed pi draws no marks.
interface Internals {
	currentLayout?: { root: Box };
	getPrimaryScrollView?(): ScrollView;
	inputListeners?: Set<unknown>;
}

function findBox(box: Box, scrollView: ScrollView): Box | undefined {
	if (box.scrollView === scrollView) return box;
	for (const child of box.children) {
		const match = findBox(child, scrollView);
		if (match) return match;
	}
	return undefined;
}

/**
 * A line with text of the message that starts at `row`. For user messages the
 * first one; for assistant messages the last one: a visible thinking block
 * comes first, the answer last.
 */
function preview(lines: readonly string[], row: number, kind: "user" | "assistant"): string {
	let first = "";
	let last = "";
	for (let i = row; i < lines.length; i++) {
		const text = stripVTControlCharacters(lines[i]!).trim();
		if (text) {
			if (!first) first = text;
			last = text;
		}
		if (lines[i]!.includes(MESSAGE_END)) break;
	}
	return kind === "user" ? first : last;
}

/** The user and assistant messages of the last rendered frame. */
function readTranscript(tui: TUI, userBg: string) {
	if (tui.mode !== "fullscreen") return undefined;
	const internals = tui as unknown as Internals;
	const scrollView = internals.getPrimaryScrollView?.();
	const root = internals.currentLayout?.root;
	const box = scrollView && root ? findBox(root, scrollView) : undefined;
	const lines = box?.scrollContentLines;
	if (!scrollView || !box || !lines) return undefined;
	const messages: Message[] = [];
	lines.forEach((line, row) => {
		// User and assistant messages both carry the marker; only the user ones have this background.
		if (!line.startsWith(MESSAGE_START)) return;
		const kind = line.includes(userBg) ? "user" : "assistant";
		messages.push({ row, text: preview(lines, row, kind), kind });
	});
	return { scrollView, messages, top: box.rect.y, height: box.rect.height };
}

/** Listen before pi's own mouse handling, which consumes every mouse sequence. */
function listenFirst(tui: TUI, listener: (data: string) => undefined): () => void {
	const remove = tui.addInputListener(listener);
	const listeners = (tui as unknown as Internals).inputListeners;
	if (listeners) {
		const all = [...listeners];
		listeners.clear();
		for (const entry of [listener, ...all]) listeners.add(entry);
	}
	return remove;
}

export default function (pi: ExtensionAPI) {
	let hide: (() => void) | undefined;

	const show = (ctx: ExtensionContext) => {
		const options: OverlayOptions = { anchor: "top-right", width: MARKS_WIDTH, margin: { right: 1 }, nonCapturing: true };
		let handle: OverlayHandle | undefined;
		void ctx.ui.custom<void>(
			(tui, _theme, _keybindings, done) => {
				let drawn: Message[] = [];
				let open = false;
				let hovered: number | undefined;
				let disposed = false;
				hide = () => done();

				const read = () => readTranscript(tui, ctx.ui.theme.getBgAnsi("userMessageBg"));
				const key = (view: ReturnType<typeof read>) =>
					view ? `${view.top},${view.height}:${view.messages.map((m) => `${m.row} ${m.text}`).join("\n")}` : "";

				const setOpen = (next: boolean) => {
					if (next === open) return;
					open = next;
					hovered = undefined;
					options.width = open
						? Math.min(LIST_MAX_WIDTH, Math.max(MARKS_WIDTH, Math.floor(tui.terminal.columns / 2)))
						: MARKS_WIDTH;
					tui.requestRender();
				};

				// Pointer events outside the overlay never reach it, so watch for them here.
				const unlisten = listenFirst(tui, (data) => {
					if (!open) return undefined;
					const match = MOUSE_SEQUENCE.exec(data);
					const bounds = handle?.getBounds();
					const x = Number(match?.[1]) - 1;
					const y = Number(match?.[2]) - 1;
					const outside =
						match &&
						bounds &&
						(x < bounds.col || x >= bounds.col + bounds.width || y < bounds.row || y >= bounds.row + bounds.height);
					if (outside || data === FOCUS_OUT) setOpen(false);
					return undefined;
				});

				return {
					render: (width: number) => {
						const view = read();
						const frame = key(view);
						// The layout is from the previous frame: draw again when this frame changed it.
						queueMicrotask(() => {
							if (!disposed && key(read()) !== frame) tui.requestRender();
						});
						drawn = [];
						if (!view || view.messages.length === 0) return [];
						const { messages, scrollView, top, height } = view;
						const current = scrollView.isFollowingEnd
							? messages.length - 1
							: Math.max(0, messages.findLastIndex((m) => m.row <= scrollView.scrollTop));
						// Leave room for the border of the open list.
						const count = Math.max(1, Math.min(messages.length, MAX_MARKS, height - 2));
						const first = Math.max(0, Math.min(current - Math.floor(count / 2), messages.length - count));
						drawn = messages.slice(first, first + count);
						// The open list draws a border line above the marks; they keep their screen rows.
						const offset = open ? 1 : 0;
						options.row = top + Math.max(0, Math.floor((height - count - 2) / 2)) + 1 - offset;
						const theme = ctx.ui.theme;
						const rows = drawn.map((message, i) => {
							const isCurrent = first + i === current;
							const mark = isCurrent
								? theme.fg("accent", message.kind === "user" ? "━━" : "●●")
								: theme.fg("dim", message.kind === "user" ? " ─" : " ··");
							if (!offset) return mark;
							const room = width - MARKS_WIDTH - 5;
							const kind = message.kind === "user" ? theme.fg("text", "›") : theme.fg("muted", "●");
							let text = truncateToWidth(message.text, room, "…");
							const pad = " ".repeat(Math.max(0, room - visibleWidth(text)));
							text = theme.fg(isCurrent ? "accent" : "text", text);
							if (i === hovered) text = theme.bold(theme.underline(text));
							return `${theme.fg("borderMuted", "│")} ${kind} ${text}${pad} ${mark}`;
						});
						if (!offset) return rows;
						const border = "─".repeat(width - 2);
						return [theme.fg("borderMuted", `╭${border}╮`), ...rows, theme.fg("borderMuted", `╰${border}╯`)];
					},
					handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
						const index = event.y - (open ? 1 : 0);
						if (event.type === "move") {
							setOpen(true);
							const changed = hovered !== index;
							hovered = index;
							return { handled: true, render: changed };
						}
						if (event.button !== "left" || event.shift || event.alt || event.ctrl) return undefined;
						// Claim the press, or it starts a text selection.
						if (event.type === "press") return { handled: true, render: false };
						if (event.type !== "click") return undefined;
						const message = drawn[index];
						const view = read();
						if (!message || !view) return undefined;
						view.scrollView.scrollTo(message.row);
						return { handled: true };
					},
					invalidate: () => {},
					dispose: () => {
						disposed = true;
						unlisten();
					},
				};
			},
			{
				overlay: true,
				overlayOptions: options,
				onHandle: (h) => {
					handle = h;
				},
			},
		);
	};

	const setVisible = (ctx: ExtensionContext, visible: boolean) => {
		if (visible === Boolean(hide)) return;
		if (visible) show(ctx);
		else {
			hide?.();
			hide = undefined;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const saved = ctx.sessionManager
			.getBranch()
			.findLast((entry) => entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE);
		const data = saved?.type === "custom" ? (saved.data as { visible?: boolean }) : undefined;
		setVisible(ctx, data?.visible ?? true);
	});

	pi.registerCommand("minimap", {
		description: "Show or hide the message marks: /minimap [on|off]",
		getArgumentCompletions: (prefix) => {
			// No list for a complete word, or Enter accepts it instead of running the command.
			const words = WORDS.filter((word) => word !== prefix && word.startsWith(prefix));
			return words.length > 0 ? words.map((word) => ({ value: word, label: word })) : null;
		},
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") return;
			const word = args.trim().toLowerCase();
			if (word && !WORDS.includes(word)) {
				ctx.ui.notify("Usage: /minimap [on|off]", "warning");
				return;
			}
			const visible = word ? word === "on" : !hide;
			pi.appendEntry(STATE_ENTRY_TYPE, { visible });
			setVisible(ctx, visible);
		},
	});
}
