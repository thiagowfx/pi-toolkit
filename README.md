# pi-toolkit

Personal toolkit of [pi](https://pi.dev) extensions.

## Extensions

### pi-version

Shows a footer warning when the running pi is outdated.

- **Red:** the running version's directory in `~/.pi/versions/` was removed
  (lazy-loaded features such as codemode fail until pi restarts).
- **Yellow:** the `pi` launcher on `PATH` would start a different version
  (read from its `<NAME>_PI_VERSION="..."` line).
- Checks at session start and after each agent run. No timer.
- Sets no status on installs without that launcher layout.

### scheduled-send

Sends the current editor text after a delay instead of immediately.

- **Shortcut:** `Alt+Shift+Enter`
- **Picker:** choose a preset delay (10s, 30s, 1m, 5m, 15m, 1h).
- **Prefix override:** start the message with a delay to skip the picker,
  e.g. `5m: summarize the log` (supports `s`, `m`, `h`).
- Uses `pi.sendUserMessage()`: starts a turn when the agent is idle, queues
  as a follow-up when the agent is busy.
- Timers do not survive `/reload` or a restart.

## Prompts

- `/c` — commit files changed in this turn without pushing.
- `/cp` — commit files changed in this turn and push.
- `/p` — push committed changes.

## Install

Local path (no copy; edits in this repo apply after `/reload`):

```jsonc
// ~/.pi/agent/settings.json
{
  "packages": ["../../Workspace/pi-toolkit"]
}
```

Future: publish to npm or a git remote and install with
`pi install npm:pi-toolkit` or `pi install git:<host>/<user>/pi-toolkit@<tag>`.
