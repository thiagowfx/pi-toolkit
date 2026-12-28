/**
 * Up ("▲") and down ("▼") arrows at the right edge of the transcript. A click
 * on ▲ scrolls to the start of the previous message, a click on ▼ to the next
 * one; user messages and assistant answers both count. A middle or right click
 * jumps to the top (▲) or to the end (▼). An arrow dims when there is no
 * message in its direction. The arrows hide while text is selected. `/arrows`
 * hides or shows the arrows;
 * `/arrows on` and `/arrows off` set it. The choice persists in the session.
 *
 * An assistant message with tool calls emits no marker in pi, so only
 * tool-free answers (the last answer of a turn) count as a message.
 *
 * Fullscreen TUI only: in regular mode the terminal owns the scrollback.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OverlayOptions, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

const WIDTH = 1;
const MESSAGE_START = "\x1b]133;A\x07";
const STATE_ENTRY_TYPE = "arrows";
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
	scrollToStart(): void;
	scrollToEnd(): void;
}

// pi-tui has no public API for these. The members are private, so each access
// tolerates their absence: a changed pi draws no arrows.
interface Internals {
	currentLayout?: { root: Box };
	getPrimaryScrollView?(): ScrollView;
	overlayStack?: { component: unknown }[];
	isOverlayVisible?(entry: { component: unknown }): boolean;
	hasOverlay(): boolean;
	hasActiveSelection?(): boolean;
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
 * While `hasOverlay()` is true, pi-tui selects screen cells instead of transcript
 * text: the copy includes the overlays, a drag does not scroll, and the
 * scrollbar ignores the mouse. Do not count the arrows.
 */
function ignoreOverlay(tui: TUI, component: unknown) {
	const internals = tui as unknown as Internals;
	if (!internals.overlayStack || !internals.isOverlayVisible) return;
	internals.hasOverlay = () =>
		internals.overlayStack!.some((entry) => entry.component !== component && internals.isOverlayVisible!(entry));
}


/** The transcript rows at which a message starts, from the last rendered frame. */
function readTranscript(tui: TUI) {
	if (tui.mode !== "fullscreen") return undefined;
	const internals = tui as unknown as Internals;
	const scrollView = internals.getPrimaryScrollView?.();
	const root = internals.currentLayout?.root;
	const box = scrollView && root ? findBox(root, scrollView) : undefined;
	const lines = box?.scrollContentLines;
	if (!scrollView || !box || !lines) return undefined;
	const rows: number[] = [];
	lines.forEach((line, row) => {
		if (line.startsWith(MESSAGE_START)) rows.push(row);
	});
	return { scrollView, rows, top: box.rect.y, height: box.rect.height };
}

export default function (pi: ExtensionAPI) {
	let hide: (() => void) | undefined;

	const show = (ctx: ExtensionContext) => {
		const options: OverlayOptions = { anchor: "top-right", width: WIDTH, margin: { right: 1 }, nonCapturing: true };
		void ctx.ui.custom<void>(
			(tui, _theme, _keybindings, done) => {
				let disposed = false;
				hide = () => done();

				const read = () => readTranscript(tui);
				const key = (view: ReturnType<typeof read>) =>
					view ? `${view.top},${view.height}:${view.scrollView.scrollTop}:${view.rows.join(",")}` : "";

				const component = {
					render: (_width: number) => {
						const view = read();
						const frame = key(view);
						// The layout is from the previous frame: draw again when this frame changed it.
						queueMicrotask(() => {
							if (!disposed && key(read()) !== frame) tui.requestRender();
						});
						// The selection highlight would cover the arrows too.
						if (!view || view.rows.length === 0 || (tui as unknown as Internals).hasActiveSelection?.()) return [];
						const { scrollView, rows, top, height } = view;
						options.row = top + Math.max(0, Math.floor((height - 2) / 2));
						const theme = ctx.ui.theme;
						const icon = (enabled: boolean, glyph: string) => theme.fg(enabled ? "accent" : "dim", glyph);
						return [
							icon(rows.some((row) => row < scrollView.scrollTop), "▲"),
							icon(!scrollView.isFollowingEnd && rows.some((row) => row > scrollView.scrollTop), "▼"),
						];
					},
					handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
						if (event.button === "none" || event.shift || event.alt || event.ctrl) return undefined;
						// Claim the press, or it starts a text selection.
						if (event.type === "press") return { handled: true, render: false };
						if (event.type !== "click") return undefined;
						const view = read();
						if (!view) return undefined;
						const { scrollView, rows } = view;
						if (event.button !== "left") {
							if (event.y === 0) scrollView.scrollToStart();
							else scrollView.scrollToEnd();
							return { handled: true };
						}
						const target =
							event.y === 0 ? rows.findLast((row) => row < scrollView.scrollTop) : rows.find((row) => row > scrollView.scrollTop);
						if (target === undefined) return { handled: true };
						scrollView.scrollTo(target);
						return { handled: true };
					},
					invalidate: () => {},
					dispose: () => {
						disposed = true;
					},
				};
				ignoreOverlay(tui, component);
				return component;
			},
			{ overlay: true, overlayOptions: options },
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

	pi.registerCommand("arrows", {
		description: "Show or hide the scroll arrows: /arrows toggles, /arrows on|off sets",
		getArgumentCompletions: (prefix) => {
			// No list for a complete word, or Enter accepts it instead of running the command.
			const words = WORDS.filter((word) => word !== prefix && word.startsWith(prefix));
			return words.length > 0 ? words.map((word) => ({ value: word, label: word })) : null;
		},
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				// Print and JSON modes have no UI and ctx.ui.notify() is a no-op there.
				if (ctx.hasUI) ctx.ui.notify("Arrows need the fullscreen TUI", "warning");
				else console.error("[arrows] /arrows needs the fullscreen TUI");
				return;
			}
			const word = args.trim().toLowerCase();
			if (word && !WORDS.includes(word)) {
				ctx.ui.notify("Usage: /arrows [on|off]", "warning");
				return;
			}
			const visible = word ? word === "on" : !hide;
			pi.appendEntry(STATE_ENTRY_TYPE, { visible });
			setVisible(ctx, visible);
		},
	});
}
