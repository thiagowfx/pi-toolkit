/**
 * Registers the finish_and_exit tool so skills (e.g. /burn) can end the pi
 * session on their own. ctx.shutdown() is deferred until the agent goes idle
 * in interactive mode, so the final summary prints before pi exits. In print
 * mode the process exits on its own and shutdown is a no-op.
 *
 * Modeled on pi's examples/extensions/shutdown-command.ts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "finish_and_exit",
		label: "Finish and Exit",
		description:
			"End the session: request a graceful shutdown of pi. The shutdown runs once the agent is idle, after the final response is delivered. Use when all work is done and the session must close itself, e.g. at the end of the /burn skill.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			ctx.shutdown();

			return {
				content: [
					{
						type: "text",
						text: "Shutdown requested. Pi exits once this response settles. Do not start new work.",
					},
				],
				details: {},
			};
		},
	});
}
