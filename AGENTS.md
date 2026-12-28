# AGENTS.md

Personal toolkit of [pi](https://pi.dev) extensions and prompt templates.

## Layout

- `extensions/<name>/index.ts`: one extension in one self-contained file. There are no
  relative imports and no shared modules; code that two extensions need is copied.
- `prompts/<name>.md`: prompt templates. The file name is the command: `c.md` is `/c`.
- `package.json`: the `pi` manifest. It lists the extensions and the prompts glob.
- `scripts/typecheck-extensions.sh`: the typecheck behind the `typecheck-extensions` hook.

## How pi loads the package

- The repo installs as a local path package (README, "Install"). Pi loads the TypeScript
  through jiti, so there is no build step. `/reload` applies an edit.
- Pi installs no dependencies for a local package, and `package.json` declares none. Import
  only what pi supplies (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`,
  `@earendil-works/pi-tui`, `typebox`) and `node:` built-ins.
- The typecheck script links these packages from the installed pi into the gitignored
  `node_modules/`. After one run, the pi API reference is local, in
  `node_modules/@earendil-works/pi-coding-agent/`: `docs/extensions.md`,
  `examples/extensions/`, and the types in `dist/`. Check an API there before you call it.

## Add an extension

1. Write `extensions/<name>/index.ts`. Start it with a doc comment: what the extension does,
   its commands, tools, and keys, and the upstream project of a fork or port.
2. List it in `pi.extensions` in `package.json`. Pi loads only the listed files; it does not
   scan `extensions/`.
3. Add a row to the README extensions table, footer status included. When the extension has
   commands or settings, also add a `### <name>` section.

A fork keeps the upstream LICENSE in its directory, for example `extensions/todo/LICENSE`.

## Add a prompt template

Write `prompts/<name>.md` with a `description` in the frontmatter (command completion shows
it), and add the command to the README "Prompts" list. The `./prompts/*.md` glob in
`package.json` loads the file.

## Commands

Every command has the same interface:

- One command per action: `/name-action`, not `/name action`. Pi lists commands, not their
  arguments, so a subcommand is hard to find. Examples: `/goal` and `/goal-clear`,
  `/dream`, `/dream-plan`, and `/dream-run`, `/stash`, `/stash-pop`, and `/stash-clear`.
- The bare `/name` does the main action. When the extension owns one piece of state, the
  bare command shows its status (`/goal`, `/dream`). When the main action creates items,
  the list command is the plural (`/schedules`, `/subagents`, `/todos`).
- A toggle takes `on|off` arguments only when the bare command toggles (`/arrows`). Any
  other fixed word is a separate command (`/absorb-auto`, `/absorb-off`).
- Aliases of built-in commands are the naming exception (`/clear` for `/new`, `/rename`
  for `/name`).
- Arguments are free text (`/btw <question>`, `/schedule 5m: ...`). A missing required
  argument yields `Usage: /name <arg>` at warning level, unless the bare form has its own
  meaning (status, last answer, an interactive prompt in the TUI).
- A command reports its result. With a UI: `ctx.ui.notify`, or the widget or overlay that
  is the point of the command. In print and JSON modes `ctx.ui.notify` is a no-op, so the
  same text goes to stderr through a local `report` helper: one-line notices get a
  `[<name>]` prefix, multi-line reports print bare. A command stays silent only when the
  UI itself is the feedback (the `/arrows` toggle).
- `pi -p /name` runs a command headless, without a model call.

## Extension conventions

- The package also loads in headless `pi` children: subagent starts `pi --mode json -p`,
  and the dream runner starts `pi -p`. Guard TUI-only features with `ctx.mode === "tui"`.
  Guard dialogs, `notify`, `setStatus`, and `setWidget` with `ctx.hasUI`.
- subagent and dream set `PI_SUBAGENT_CHILD=1` and `PI_DREAM_CHILD=1` in the child
  environment. An extension that must not run in a child returns early when one is set.
- Start timers and child processes in `session_start` or in the command that needs them, not
  in the factory. Stop them in an idempotent `session_shutdown` handler: `/new`, `/resume`,
  `/fork`, and `/reload` replace the extension instance.
- Footer status: `ctx.ui.setStatus(key, text)`. powerline-status replaces the footer and
  shows the status of every key.
- Session state goes into the session, not to disk: `pi.appendEntry()` writes custom entries
  that stay out of the LLM context, and the extension replays them on `session_start`
  (goal, prompt-stash, session-recap, todo).
- Side model calls (btw, goal, session-recap) use the cheapest available model, a fresh
  `sessionId`, `cacheRetention: "none"`, the pi retry settings (`pi.getSettings().retry`),
  and one fallback to the next-cheapest model. The three files have identical copies of the
  helpers (`cheapestAvailableModel`, `fallbackModel`, `capConversation`, and others). Change
  all three copies together.
- Indent with tabs. double-paste and pi-version use two spaces; keep the style of the file.

## Checks

- `prek run --all-files` runs the hooks. `typecheck-extensions` runs `tsc --strict` on the
  extensions; `scripts/typecheck-extensions.sh` runs it alone.
- There is no test suite. Exercise a change in pi after `/reload`. When it touches UI, also
  run a headless prompt (`pi -p "<prompt>"`), the way the children run it.
- A local hook in `.pre-commit-config.yaml` rejects one banned word in every file,
  case-insensitive. Keep work-only names, hosts, and paths out of the repo. Write pi install
  paths as `~/.pi/versions/<version>/`: a local version string can contain the word.
- When codespell flags a real word, add it to `.codespell-ignore-words.txt`.

## Commits

Subject `<extension>: <change>`, for example `goal: /goal-clear replaces /goal clear`. A new
extension: `Add <name> extension: <what it does>`. Other areas: `README:`, `prompts:`,
`prek:`.
