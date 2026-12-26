/**
 * A column of marks at the right edge of the transcript, one per user message.
 * Click a mark to scroll to that message. The mark of the message in view is
 * heavier. `/minimap` hides or shows the column.
 *
 * Fullscreen TUI only: in regular mode the terminal owns the scrollback.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OverlayOptions, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

const WIDTH = 2;
const MESSAGE_START = "\x1b]133;A\x07";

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

// pi-tui has no public API for the transcript. These members are private, so
// each access tolerates their absence: a changed pi draws no marks.
interface Internals {
	currentLayout?: { root: Box };
	getPrimaryScrollView?(): ScrollView;
}

function findBox(box: Box, scrollView: ScrollView): Box | undefined {
	if (box.scrollView === scrollView) return box;
	for (const child of box.children) {
		const match = findBox(child, scrollView);
		if (match) return match;
	}
	return undefined;
}

/** The user messages of the last rendered frame, as transcript rows. */
function readTranscript(tui: TUI, userBg: string) {
	if (tui.mode !== "fullscreen") return undefined;
	const internals = tui as unknown as Internals;
	const scrollView = internals.getPrimaryScrollView?.();
	const root = internals.currentLayout?.root;
	const box = scrollView && root ? findBox(root, scrollView) : undefined;
	if (!scrollView || !box?.scrollContentLines) return undefined;
	const rows: number[] = [];
	box.scrollContentLines.forEach((line, row) => {
		// User and assistant messages both carry the marker; only the user ones have this background.
		if (line.startsWith(MESSAGE_START) && line.includes(userBg)) rows.push(row);
	});
	return { scrollView, rows, top: box.rect.y, height: box.rect.height };
}

export default function (pi: ExtensionAPI) {
	let hide: (() => void) | undefined;

	const show = (ctx: ExtensionContext) => {
		const options: OverlayOptions = { anchor: "top-right", width: WIDTH, margin: { right: 1 }, nonCapturing: true };
		void ctx.ui.custom<void>(
			(tui, _theme, _keybindings, done) => {
				let drawn: number[] = [];
				let drawnKey = "";
				let disposed = false;
				hide = () => done();

				const read = () => readTranscript(tui, ctx.ui.theme.getBgAnsi("userMessageBg"));
				const key = (view: ReturnType<typeof read>) => (view ? `${view.top},${view.height}:${view.rows}` : "");

				return {
					render: () => {
						const view = read();
						drawnKey = key(view);
						// The layout is from the previous frame: draw again when this frame changed it.
						queueMicrotask(() => {
							if (!disposed && key(read()) !== drawnKey) tui.requestRender();
						});
						drawn = [];
						if (!view || view.rows.length === 0) return [];
						const { rows, scrollView, top, height } = view;
						const current = scrollView.isFollowingEnd
							? rows.length - 1
							: Math.max(0, rows.findLastIndex((row) => row <= scrollView.scrollTop));
						const count = Math.min(rows.length, height);
						const first = Math.max(0, Math.min(current - Math.floor(count / 2), rows.length - count));
						drawn = rows.slice(first, first + count);
						options.row = top + Math.floor((height - count) / 2);
						const theme = ctx.ui.theme;
						return drawn.map((_, i) => (first + i === current ? theme.fg("accent", "━━") : theme.fg("dim", " ─")));
					},
					handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
						if (event.button !== "left" || event.shift || event.alt || event.ctrl) return undefined;
						// Claim the press, or it starts a text selection.
						if (event.type === "press") return { handled: true, render: false };
						if (event.type !== "click") return undefined;
						const row = drawn[event.y];
						const view = read();
						if (row === undefined || !view) return undefined;
						view.scrollView.scrollTo(row);
						return { handled: true };
					},
					invalidate: () => {},
					dispose: () => {
						disposed = true;
					},
				};
			},
			{ overlay: true, overlayOptions: options },
		);
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode === "tui") show(ctx);
	});

	pi.registerCommand("minimap", {
		description: "Show or hide the message marks at the right of the transcript",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") return;
			if (hide) {
				hide();
				hide = undefined;
			} else show(ctx);
		},
	});
}
