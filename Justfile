# List recipes
default:
    @just --list

# The dream recipes run the dream extension's commands headless: no model call, no session file.

# Show the dream status: last dream, window, due or not
[group('dream')]
dream:
    @pi -p --no-session /dream

# Show the batches the next dream would run, without starting it
[group('dream')]
dream-plan:
    @pi -p --no-session /dream-plan

# Start a dream now in the background, e.g. `just dream-run provider/id`; the config's model wins
[group('dream')]
dream-run model="":
    @pi -p --no-session {{ if model != "" { "--model " + quote(model) } else { "" } }} /dream-run

# Follow the status log of the newest dream run (Ctrl+C to stop)
[group('dream')]
dream-log:
    #!/usr/bin/env bash
    set -euo pipefail
    runs="$HOME/.pi/agent/dream/runs"
    # Run ids are YYYY-MM-DD-HHMM, so name order is time order.
    run=$(find "$runs" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sort | tail -1 || true)
    if [[ -z "$run" ]]; then
        echo "no dream runs under $runs" >&2
        exit 1
    fi
    echo "$run" >&2
    tail -n +1 -f "$run/status.log"
