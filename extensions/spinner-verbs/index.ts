/**
 * Rotates a whimsical gerund in the working loader while the agent runs,
 * in the style of Claude Code's status line: "Spelunking...", "Cogitating...".
 *
 * Uses ctx.ui.setWorkingMessage(), so the message survives loader recreations
 * between turns. One random pastel color per session: the verb rotates, the
 * color stays. Restores the default "Working..." when the agent settles.
 * No commands, no keys.
 */

import { okhslColor } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const VERBS = [
	// keep-sorted start
	"Bebopping",
	"Brewing",
	"Cerebrating",
	"Churning",
	"Coalescing",
	"Cogitating",
	"Combobulating",
	"Concocting",
	"Conjuring",
	"Contemplating",
	"Crunching",
	"Deliberating",
	"Discombobulating",
	"Divining",
	"Elucidating",
	"Fermenting",
	"Finagling",
	"Flibbertigibbeting",
	"Forging",
	"Frolicking",
	"Germinating",
	"Grokking",
	"Ideating",
	"Incubating",
	"Inferring",
	"Jiving",
	"Manifesting",
	"Marinating",
	"Meandering",
	"Moseying",
	"Mulling",
	"Noodling",
	"Percolating",
	"Perusing",
	"Philosophising",
	"Pontificating",
	"Puttering",
	"Puzzling",
	"Reticulating",
	"Ruminating",
	"Scheming",
	"Schlepping",
	"Simmering",
	"Smooshing",
	"Spelunking",
	"Stewing",
	"Sussing",
	"Synthesizing",
	"Tinkering",
	"Transmuting",
	"Unfurling",
	"Vibing",
	"Whirring",
	"Wibbling",
	"Wrangling",
	// keep-sorted end
];

const ROTATE_MS = 10_000;

function randomPastel() {
	// Random hue, fixed pastel saturation/lightness.
	return okhslColor(Math.random() * 360, 0.7, 0.75);
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | null = null;
	let lastVerb: string | null = null;
	let color: ReturnType<typeof randomPastel> | null = null;

	function rotate(ctx: ExtensionContext) {
		let verb: string;
		do {
			verb = VERBS[Math.floor(Math.random() * VERBS.length)];
		} while (verb === lastVerb);
		lastVerb = verb;
		color ??= randomPastel();
		ctx.ui.setWorkingMessage(ctx.ui.theme.style(`${verb}...`, { fg: color }));
	}

	function start(ctx: ExtensionContext) {
		if (timer) return;
		rotate(ctx);
		timer = setInterval(() => rotate(ctx), ROTATE_MS);
	}

	function stop(ctx: ExtensionContext) {
		if (timer) {
			clearInterval(timer);
			timer = null;
		}
		lastVerb = null;
		ctx.ui.setWorkingMessage();
	}

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		stop(ctx);
		color = null; // New session, new color.
	});

	pi.on("agent_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		start(ctx);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		stop(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		stop(ctx);
	});
}
