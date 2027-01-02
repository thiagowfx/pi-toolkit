# pi-toolkit

Personal toolkit of [pi](https://pi.dev) extensions.

## Extensions

| Extension | What it does | Footer status |
| --- | --- | --- |
| `alias` | `/clear` for `/new`, `/rename` for `/name` (shows current name with no argument) | none |
| `arrows` | Fullscreen: up/down arrows at the right of the transcript; click scrolls to the previous or next message | none (overlay at the right edge) |
| `ask-user-question` | `ask_user_question` tool: the model asks 1-4 multiple-choice questions in one dialog | none |
| `absorb` | `/absorb` runs the absorb skill now; auto mode (`/absorb-auto`, `/absorb-off`) files the turn's learnings into the Obsidian journal after every run on its own | `✎ absorb` |
| `awake-guard` | Keeps the Mac awake (caffeinate) while the agent runs a turn | none |
| `btw` | `/btw <question>` asks a side question; the answer shows in a widget above the editor and never enters the conversation | none (widget above the editor) |
| `double-paste` | Second paste expands collapsed `[paste #N]` markers inline | `paste again to expand` hint |
| `dream` | Weekly: starts the `dream` skill headless in the background to consolidate an Obsidian agent journal | `dreaming` while a run is active |
| `goal` | `/goal <condition>`: keeps the agent working until a model judges the condition met | `◎ goal <elapsed>` |
| `loop-guard` | Detects tool-call cycles, read thrash, repeated errors, and repeated prose; warns the model, then blocks the call | none |
| `persistent-pty` | `pty_session` tool: stateful interactive PTY sessions (shell/REPL/SSH) that survive across turns; `waitFor` blocks until the output matches a regex | `PTY: N active` |
| `pi-version` | Warns when the running pi is outdated or its version dir was removed | red/yellow version warning |
| `powerline-status` | Powerline footer: model (shade by output price: dimmer to brighter), thinking level, cwd, git branch, context (stronger emphasis as it fills, a red block above 90%, underlined above 200k tokens), cache, cost | replaces the footer |
| `prompt-stash` | `Ctrl+S` stashes editor text; `Ctrl+Shift+S` pops; `/stash` lists, `/stash-pop` pops, `/stash-clear` drops all | `[⎇ N stashed]` |
| `quit` | `finish_and_exit` tool: the model ends the pi session on its own (e.g. at the end of the `/burn` skill) | none |
| `scheduled-send` | `Alt+Shift+Enter` sends the editor text after a delay | `⏰ N scheduled` while sends are pending |
| `session-id` | Current session ID, copyable for `pi --session <id>` | `sid:<uuid>` |
| `session-recap` | Markdown recap card on `/recap`; one-line widget recap on idle and resume | none (widget above the editor) |
| `spinner-verbs` | Rotates a whimsical gerund in the working loader ("Spelunking...") while the agent runs | none (working loader) |
| `subagent` | Runs a task in a background `pi` process; the result comes back as a message | none (widget above the editor) |
| `titlebar-spinner` | Braille spinner in the terminal title while the agent works | none (sets the title) |
| `todo` | `todo` tool for the model, a live task panel above the editor, `/todos` | none (widget above the editor) |

### How the footer composes

`powerline-status` replaces the footer and renders every status entry that
other extensions publish via `ctx.ui.setStatus()`:

```mermaid
flowchart LR
    session-id -- setStatus --> PS
    prompt-stash -- setStatus --> PS
    pi-version -- setStatus --> PS
    double-paste -- setStatus --> PS
    PS[powerline-status<br>setFooter] --> footer[Terminal footer]
```

### arrows

Up ("▲") and down ("▼") arrows at the right edge of the transcript. A
click on ▲ scrolls to the start of the previous message, a click on ▼ to the
next one. User messages and model answers both count. A middle or right click
jumps to the top (▲) or to the end (▼). An arrow dims when there is no
message in its direction. The arrows hide while text is selected, and a copy
never includes them.

An answer with tool calls emits no marker in pi, so only the tool-free answer
at the end of a turn counts as a message.

- `/arrows off` hides the arrows and `/arrows on` shows them. `/arrows` alone
  toggles them. The choice persists in the session; a new session shows them.
- Fullscreen TUI mode only. Hide the arrows before you change the TUI mode in
  `/settings`: pi does not switch modes while an overlay exists.
- It reads private `pi-tui` members. After a pi upgrade that renames them, no
  arrows show.

### pi-version

Shows a footer warning when the running pi is outdated.

- **Red:** the running version's directory in `~/.pi/versions/` was removed
  (lazy-loaded features such as codemode fail until pi restarts).
- **Yellow:** the `pi` launcher on `PATH` would start a different version
  (read from its `<NAME>_PI_VERSION="..."` line).
- Checks at most once an hour, after an agent run, and again at session
  start (a `/reload` must not clear a standing warning). No timer.
- Sets no status on installs without that launcher layout.

### session-recap

Recaps the session in two forms.

- **Manual:** `/recap` generates a multi-line markdown recap card (goal, state,
  next action) in the chat transcript, with a spinner while it runs. The card
  persists in the session outside the LLM context, so a resumed session shows
  it without a model call.
- **Idle:** after the agent settles and you stay idle for 5 minutes, one
  automatic one-line recap appears in a widget above the editor.
- **Resume:** reopening a session shows the saved one-line recap instantly
  when it is still current; otherwise it regenerates.
- The widget recap clears when you send a message. The latest widget recap
  persists in the session (outside the LLM context), so a resumed session
  shows it without a model call.
- Headless (`pi -p /recap`): the card prints to stderr instead.
- Uses the cheapest available model automatically (recap prompts are
  input-heavy, so input price decides; ties prefer non-Google models, then
  output price); each request gets a fresh session ID and no cache retention,
  so recaps never touch the conversation's continuation state. When the
  cheapest model fails after its retries are exhausted, one fallback attempt
  runs with the next-cheapest model.

### ask-user-question

Lets the model ask instead of guess. The `ask_user_question` tool opens a
dialog of 1-4 questions with 2-4 options each.

- **Schema:** the same as Claude Code's `AskUserQuestion` and
  `@juicesharp/rpiv-ask-user-question`: `question`, `header`, `options[]`
  (`label`, `description`, optional `preview`), `multiSelect`.
- **Keys:** `↑`/`↓` move, `Enter` selects, `1`-`5` pick directly,
  `Tab`/`←`/`→` switch questions, `Space` toggles on multi-select, `Esc`
  declines.
- **Free text:** every question ends with a `Type something.` row. On
  multi-select, the text goes back with the checked options. `Esc` leaves
  the editor and keeps the draft.
- **Previews:** a focused option's markdown `preview` shows beside the options
  (terminal 100 columns or wider) or under them.
- Answering the last open question submits. Parallel calls queue up, one
  dialog at a time.
- Rings the terminal bell when a dialog opens, so a background tab gets
  your attention.
- RPC hosts get plain select/input dialogs. Print and JSON runs (for example
  subagents) do not see the tool.
- About 500 lines; the rpiv package is about 6,600. Dropped: notes, the
  submit/review tab, collapse mode, i18n, the config file, and the event bus.

### absorb

Files the session's learnings into the Obsidian journal, by command or on
its own after every run.

- `/absorb [args]` runs absorb now: it fires the absorb skill as a user
  message, with the args appended (`/absorb <url>` works like
  `/skill:absorb <url>`).
  `/absorb-auto` turns auto mode on, `/absorb-off` turns it off.
  Auto mode starts off; turn it on for knowledge sessions.
- In auto mode, when a run started by a user prompt is about to settle, the
  extension appends a hidden absorb reminder and requests one continuation.
  The agent updates the session note and the matching topic notes per its
  journal instructions, or replies with one short line when the turn taught
  nothing worth keeping.
- The reminder fires once per prompt; the continuation it starts does not
  re-arm, so there is no loop. Aborted runs (`Esc`) never absorb. An
  absorb-now run does not trigger auto mode: the skill already absorbed.
- The toggle persists in the session, so a resumed session keeps it.
- Auto mode costs one full model request per run; on a chatty session with
  little to file, `/absorb-off` turns it off.
- Does nothing in subagent and dream children.

### btw

Asks a side question without touching the conversation.

- `/btw <question>` sends the question and the session context (read-only) to
  the cheapest available model and shows the answer as markdown lines in a
  widget above the editor (capped at 8 lines, then an ellipsis).
- `/btw` with no argument shows the last answer again.
- A follow-up `/btw` sees the earlier asides and their answers.
- The answer widget and that history clear when you send a message.
- The question and the answer never enter the transcript, the session, or the
  LLM context, and the request uses a fresh session ID with no cache
  retention, so asides never touch the conversation's continuation state.
  When the cheapest model fails after its retries are exhausted, one
  fallback attempt runs with the next-cheapest model.
- Works while the agent runs; the command never becomes a steering or
  follow-up message. One question at a time.

### goal

Keeps the agent working until a condition holds, like Claude Code's
[`/goal`](https://code.claude.com/docs/en/goal).

- `/goal <condition>` sets the goal (replacing any active one) and starts a
  run with the condition as the directive. `/goal` shows the status;
  `/goal-clear` removes it.
- Each time the agent is about to stop (`agent_before_settle`), the cheapest
  available model judges the condition against the conversation: **not met**
  puts the reason in the transcript and the agent continues; **met** or
  **impossible** clears the goal. One fallback attempt runs with the
  next-cheapest model when the first fails or returns an unreadable verdict.
- The evaluator cannot run tools, so write conditions the agent can prove in
  the transcript ("`npm test` exits 0"). Add a bound such as "or stop after
  20 turns" to cap the loop; the evaluator sees the evaluation count and the
  elapsed time.
- The goal pauses (stays set, stops the loop) after a failed run, a failed
  evaluation, or 3 runs in a row without a tool call. Your next message
  resumes it. `Esc` stops the current run and keeps the goal.
- An active goal comes back on resume, with its timer reset. Evaluator cost
  counts in the footer and `/session`.
- Headless: `pi -p "/goal <condition>"` holds until the loop ends; pauses
  print to stderr.
- Not ported: Claude Code's deferral while background work runs, and its
  idle check-ins.

### loop-guard

Catches an agent that repeats itself without progress. Forked from the
Loop & Chant Guard module of chenglong-liu/pi-toolkit.

- **Tool cycles:** the same call, or a cycle of up to 8 calls (`A B A B`,
  `A B C A B C`), compared by tool name, canonical arguments, and result.
  Polling that sees new output is not a loop.
- **Read thrash:** `read`, `grep`, `find`, or `ls` repeats the same query or
  the same file lines with no mutating call in between.
- **Error stagnation:** a tool fails with the same error again, even with
  small argument changes.
- **Chant loops:** a 50-char piece of assistant text or thinking repeats 10+
  times. The next model call gets a warning message.
- Tiers by repeat count: 3x warning and 4x elevated append a loop report to
  the tool result, 6x critical also notifies, 8x blocks the call. With a UI,
  a dialog can allow one more attempt; after 60 s it blocks on its own.
- No commands, no settings.

### subagent

Runs a task in a background `pi` child process, so you can keep working in
the main session.

- **Ask:** "do foo in a subagent". The model calls the `subagent` tool, which
  returns at once.
- **Command:** `/subagent <task>` starts one directly, without a model turn.
- **Names:** each child gets a name like `deer-1` (an animal plus a
  counter), used in the widget, the result, and the child session name.
- **Result:** when the child finishes, its final answer arrives as a message
  and starts a turn (or queues as a follow-up while the agent is busy).
- **Widget:** a sticky list above the editor, like the todo list, while any
  child runs. One row per child: id, current activity (`starting`,
  `thinking`, or the tool with its command or file name), elapsed time, and
  task. It updates every second and goes away when no child runs.
- **Peek:** click a widget row (fullscreen TUI), or pick a run in
  `/subagents`, to open a live overlay: the child's tool calls, the last
  lines of each tool output, and its replies, each kind with its own marker
  and color. The overlay follows the newest activity. `↑`/`↓`, `PgUp`/`PgDn`,
  and the mouse wheel scroll back; `End` follows again. `s` twice stops a running
  child; `Esc`, `q`, or a click on the widget closes it. A stopped child's result joins the context without
  starting a turn.
- **`/tree`:** subagent entries get labels: `▶ heron-1` at the start,
  `✓ heron-1` or `✗ heron-1` at the result. The labeled-only filter
  (`Ctrl+L` in `/tree`) lists them. `/subagent` also adds a start entry,
  so the model knows about the run.
- **Transcript:** each child saves its session, named `subagent: <task>`.
  Open it with `pi --session <id>` (the id is in the result message).
- **Herdr:** inside a herdr terminal, the child starts through `hc run` and
  shows as a helper under the agent's tab, named after the run (`heron-1`).
  Peek at it with `terminal.peek`; stop works through `hc kill`. Outside
  herdr the child is a plain background process.
- **Program status:** while children run, pi reports `working` over
  [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status)
  instead of `done` or `idle`, so herdr-app and other agent dashboards do not
  show the session as finished. `blocked` and `error` pass through.
- The child uses the current model and thinking level, unless the tool call
  names a `model`. Child usage counts toward the session cost.
- The child cannot see the conversation; the task must be self-contained.
- Children stop when the session shuts down (quit, `/new`, `/resume`,
  `/reload`). At most 6 run at once, and a session can start 24 in total
  (finished runs count; `/new` resets the count). Children cannot spawn
  subagents.
- A minimal take on
  [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents):
  one background mode, no agent definitions, chains, or workflows.

### dream

Schedules the `dream` skill from
[thiagowfx/skills](https://github.com/thiagowfx/skills): a weekly
consolidation pass over an Obsidian agent journal.

- **Config:** `~/.pi/agent/dream/config.json`, e.g.
  `{"vault": "~/Documents/Notes", "agentsDir": "98 agents"}`. Both keys are
  required; without them the extension does nothing. An optional
  `"model": "provider/id"` pins the model; without it, runs use the model of
  the session that starts them. `"thinking"` defaults to that session's
  thinking level. A config file that exists but is broken (invalid JSON,
  missing keys, unknown `"thinking"`, paths that do not exist) warns on
  session start and in every command.
- **When:** checked on session start in interactive sessions. Due Friday to
  Sunday when no dream ran since the most recent Friday, or any day when the
  last dream is more than 9 days old. The newest
  `<agentsDir>/reports/<YYYY-MM>/<YYYY-MM-DD HHMM> - dream.md` marks the last
  run. With no report yet, nothing starts on its own.
- **Run:** groups the session notes changed since the last dream by their
  `topic:`, packs them into batches, and starts a detached runner under
  `caffeinate -i`. The runner runs `pi -p "/skill:dream batch ..."` per batch,
  then `pi -p "/skill:dream consolidate ..."`, which writes the report. It
  outlives the session that started it: it drops that session's sandbox
  proxy, temp CA file, and sandbox opt-out. A run cannot start from a
  sandboxed session: the runner inherits the Seatbelt profile, so its model
  calls fail. The session-start check refuses there; `just dream-run` runs
  unsandboxed (`PI_SIMPLE_SANDBOX=0`).
- **State:** plan, batch lists, logs, and the pi session of each step
  (`sessions/`, open one with `pi --session <path>`) live under
  `~/.pi/agent/dream/runs/<run-id>/`; the lock is `~/.pi/agent/dream/lock`.
  A failed run writes no report; the next automatic try waits 12 hours.
- **Git:** when the vault is the top of a git repo, the runner commits all
  changes before the run (`dream <run-id>: snapshot`) and after each batch and
  the consolidate step. A step that changed nothing makes no commit. The run
  stops when the snapshot fails. At the end, `status.log` (and dream-log, and
  `/dream`) shows the `git diff <from>..<to>` command for the whole run. Edits
  made to the vault during a run are part of that diff. Without git or a repo,
  the run does no git.
- **Commands:** `/dream` (status), `/dream-plan` (batches, no run),
  `/dream-run` (start now, also the first run). A run that stops before its
  `end` line is unfinished: `/dream-run` resumes it instead of planning a new
  one, and the runner skips the batches the previous attempt finished.
- **Shell:** `just dream`, `just dream-plan`, and `just dream-run [provider/id]`
  run the same commands headless (`pi -p --no-session`), with no model call.
  `just dream-run -w` (or `--watch`) follows the run with dream-log after
  starting it.
  `just dream-diff [run-id]` shows the commits and diffs of a run, the newest
  by default.
  `just dream-stop [run-id]` stops a live run: it terminates the runner's process
  group, so the batch in flight dies too, and removes the lock.
- **Watch a run:** `just dream-log [run-id] [--once]` follows a run live: each
  step with its notes and topics, every tool call and edit, model errors, a
  heartbeat while the model works, and per-step turns and cost. It exits when
  the run ends (exit 1 with no report) or the runner dies.

### scheduled-send

Sends the current editor text after a delay instead of immediately.

- **Shortcut:** `Alt+Shift+Enter`
- **Picker:** choose a preset delay (10s, 30s, 1m, 5m, 15m, 1h).
- **Prefix override:** start the message with a delay to skip the picker,
  e.g. `5m: summarize the log` (supports `s`, `m`, `h`).
- Uses `pi.sendUserMessage()`: starts a turn when the agent is idle, queues
  as a follow-up when the agent is busy.
- **Program status:** while sends are pending, pi reports `working` over
  [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status)
  instead of `done` or `idle`, so herdr-app and other agent dashboards do not
  show the session as finished. `blocked` and `error` pass through. The
  extension wraps the terminal's `setProgramStatus`, because pi has no API
  for it.
- Pending sends persist as session entries and re-arm on session start, so
  they survive `/reload`, `/resume`, and restarts. A send that came due while
  pi was down fires at once when it is less than 5 minutes overdue; older
  sends are dropped with a notification.

### todo

A task list for the model.

- **Tool:** `todo` with `create` (one task, or a batch via `tasks[]`),
  `update`, `list`, `get`, `delete`, `clear`. Status moves
  pending → in_progress → completed, plus deleted. `blockedBy` dependencies
  are checked for missing ids and cycles.
- **Panel:** above the editor, `Todos (done/total)`. Completed tasks stay
  for the turn that completed them. Past 12 rows it drops completed tasks
  first; `Ctrl+O` shows every task.
- **Command:** `/todos` prints the list grouped by status.
- **State:** no disk writes. Each change appends a snapshot to the session;
  session start, compaction, and `/tree` replay the last one.
- Forked from
  [juicesharp/rpiv-todo](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-todo)
  (MIT, see `extensions/todo/LICENSE`). Dropped: i18n, the config file, the
  collapse shortcut, `owner`/`metadata` fields. Sessions written by rpiv-todo
  still replay.

## Prompts

- `/c` — commit files changed in this turn without pushing.
- `/cp` — commit files changed in this turn and push.
- `/p` — push committed changes.

## Install

Local path (no copy; edits in this repo apply after `/reload`):

```jsonc
// ~/.pi/agent/settings.json
{
  "packages": ["~/src/github.com/thiagowfx/pi-toolkit"]
}
```

Future: publish to npm or a git remote and install with
`pi install npm:pi-toolkit` or `pi install git:<host>/<user>/pi-toolkit@<tag>`.
