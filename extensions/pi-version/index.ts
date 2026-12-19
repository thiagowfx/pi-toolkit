/**
 * Shows a footer warning when this pi process runs an older version than the one the `pi`
 * launcher would start, or when the running version's install directory was removed.
 * A removed directory breaks lazy-loaded features (for example codemode) until pi restarts.
 *
 * Works with launcher scripts that pin the version in a `<NAME>_PI_VERSION="..."` line and
 * install versions under `~/.pi/versions/<version>/`. Elsewhere it sets no status.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "pi-version";
const VERSIONS_DIR = join(homedir(), ".pi", "versions");
const VERSION_IN_PATH = /\/\.pi\/versions\/([^/]+)\//;
const VERSION_IN_LAUNCHER = /^[A-Z][A-Z0-9_]*_PI_VERSION="([^"]+)"/m;
// A launcher script is small; skip anything larger, such as a compiled binary.
const MAX_LAUNCHER_BYTES = 1024 * 1024;
const RECHECK_AFTER_MS = 60 * 60 * 1000;

function runningVersion(): string | undefined {
  const candidates: string[] = [...process.argv, ...process.execArgv];
  try {
    candidates.push(import.meta.resolve("@earendil-works/pi-coding-agent"));
  } catch {
    // Resolution can fail under some loaders; argv usually has the path.
  }
  for (const candidate of candidates) {
    const match = VERSION_IN_PATH.exec(decodeURIComponent(candidate));
    if (match) return match[1];
  }
  return undefined;
}

function installedVersion(): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const launcher = join(dir, "pi");
    try {
      if (statSync(launcher).size > MAX_LAUNCHER_BYTES) continue;
      return VERSION_IN_LAUNCHER.exec(readFileSync(launcher, "utf8"))?.[1];
    } catch {
      // Not in this PATH entry.
    }
  }
  return undefined;
}

function update(ctx: ExtensionContext, running: string | undefined): void {
  if (!ctx.hasUI || !running) return;
  const theme = ctx.ui.theme;
  const installed = installedVersion();
  if (!existsSync(join(VERSIONS_DIR, running))) {
    ctx.ui.setStatus(STATUS_KEY, theme.fg("error", `pi ${running} removed, restart pi`));
  } else if (installed && installed !== running) {
    ctx.ui.setStatus(STATUS_KEY, theme.fg("warning", `pi ${running} → ${installed}, restart pi`));
  } else {
    ctx.ui.setStatus(STATUS_KEY, undefined);
  }
}

export default function (pi: ExtensionAPI) {
  const running = runningVersion();
  let lastCheck = 0;

  const check = (ctx: ExtensionContext) => {
    lastCheck = Date.now();
    update(ctx, running);
  };

  // The check is cheap. Run it at session start so a /reload does not clear
  // the warning while the skew persists.
  pi.on("session_start", async (_event, ctx) => check(ctx));

  // Updates are rare: recheck at most hourly, piggybacking on agent runs.
  pi.on("agent_settled", async (_event, ctx) => {
    if (Date.now() - lastCheck < RECHECK_AFTER_MS) return;
    check(ctx);
  });
}
