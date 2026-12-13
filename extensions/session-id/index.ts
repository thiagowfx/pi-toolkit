/**
 * Shows the current session ID in the footer via ctx.ui.setStatus().
 * Rendered by the powerline-status extension through footerData.getExtensionStatuses().
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const id = ctx.sessionManager.getSessionId();
		ctx.ui.setStatus("session-id", ctx.ui.theme.fg("dim", `session:${id}`));
	});
}
