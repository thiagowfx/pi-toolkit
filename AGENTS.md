# AGENTS.md

Personal toolkit of [pi](https://pi.dev) extensions and prompt templates.

## Add an extension

1. Write `extensions/<name>/index.ts`.
2. List it in `pi.extensions` in `package.json`. Pi loads only the listed files; it does not
   scan `extensions/`.
3. Add a row to the README extensions table and, when the extension has commands or
   settings, a `### <name>` section.

## Commands

- One command per action: `/name-action`, not `/name action`. Pi lists commands, not their
  arguments, so a subcommand is hard to find. Examples: `/goal` and `/goal-clear`,
  `/dream`, `/dream-plan`, and `/dream-run`.
- The bare `/name` does the main or read-only action, for example show the status.
- Free-text arguments are fine (`/btw <question>`, `/schedule 5m: ...`). The rule is about
  fixed subcommand words.

## Checks

`prek run --all-files` runs the hooks. `typecheck-extensions` runs `tsc --strict` on the
extensions.
