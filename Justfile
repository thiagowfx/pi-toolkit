# List recipes
default:
    @just --list

# The dream recipes run the dream extension's commands headless: no model call, no session file.

# Show the dream status: last dream, window, due or not. --now starts a run, same as dream-run (other args pass through)
[group('dream')]
dream *args:
    #!/bin/sh
    set -eu
    now=0
    rest=''
    set -- {{ args }}
    for a in "$@"; do
      case "$a" in
        --now) now=1 ;;
        *) rest="$rest $a" ;;
      esac
    done
    if [ "$now" = 1 ]; then
      # intentional word splitting on $rest
      exec just dream-run $rest
    fi
    [ -z "$rest" ] || { echo "dream: unknown arguments:$rest (did you mean --now?)" >&2; exit 1; }
    pi -p --no-session /dream

# Show the batches the next dream would run, without starting it
[group('dream')]
dream-plan:
    @pi -p --no-session /dream-plan

# Start a dream now in the background, e.g. `just dream-run provider/id`; the config's model wins. -w/--watch follows the run with dream-log
[group('dream')]
dream-run *args:
    #!/bin/sh
    set -eu
    model=""
    watch=0
    set -- {{ args }}
    for a in "$@"; do
      case "$a" in
        -w|--watch) watch=1 ;;
        *) model="$a" ;;
      esac
    done
    # Unsandboxed: a runner spawned inside the deadbolt sandbox inherits it, and its model calls fail.
    if [ -n "$model" ]; then
      PI_SIMPLE_SANDBOX=0 pi -p --no-session --model "$model" /dream-run
    else
      PI_SIMPLE_SANDBOX=0 pi -p --no-session /dream-run
    fi
    [ "$watch" = 0 ] || exec node extensions/dream/log.ts

alias dream-tail := dream-log
# Follow a dream run live (newest by default): steps, tool calls, edits, errors, cost. --once prints and exits
[group('dream')]
dream-log *args:
    @node extensions/dream/log.ts {{ args }}

# Show the vault commits and diffs of a dream run (newest by default)
[group('dream')]
dream-diff run="":
    #!/bin/sh
    set -eu
    dir="$HOME/.pi/agent/dream/runs"
    id="{{ run }}"
    if [ -z "$id" ]; then id=$(ls "$dir" | sort | tail -1); fi
    [ -n "$id" ] || { echo "no dream runs" >&2; exit 1; }
    range=$(cat "$dir/$id/git-range" 2>/dev/null) || { echo "no git history for dream run $id" >&2; exit 1; }
    vault=$(node -p 'require(process.argv[1]).vault' "$dir/$id/plan.json")
    if git -C "$vault" diff --quiet "$range"; then echo "dream run $id changed nothing"; exit 0; fi
    git -C "$vault" log --reverse --stat --patch "$range"

# Stop a dream run (newest by default): terminates the runner process group, so the batch in flight dies too
[group('dream')]
dream-stop run="":
    #!/bin/sh
    set -eu
    dir="$HOME/.pi/agent/dream"
    id="{{ run }}"
    if [ -z "$id" ]; then id=$(ls "$dir/runs" | sort | tail -1); fi
    pid=$(cat "$dir/lock" 2>/dev/null || true)
    if [ -n "$pid" ] && { ! kill -0 "$pid" 2>/dev/null || ! ps -o command= -p "$pid" | grep -q "dream/runs/$id"; }; then pid=""; fi
    if [ -z "$pid" ]; then pid=$(pgrep -f "dream/runs/$id/run.sh" | head -1 || true); fi
    if [ -z "$pid" ]; then echo "no live runner for $id"; exit 1; fi
    pgid=$(ps -o pgid= -p "$pid" | tr -d ' ')
    kill -TERM -- "-$pgid"
    rm -f "$dir/lock"
    echo "stopped dream $id (process group $pgid)"
