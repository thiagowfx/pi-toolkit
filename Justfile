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

# Follow a dream run live (newest by default): steps, tool calls, edits, errors, cost. --once prints and exits
[group('dream')]
dream-log *args:
    @node extensions/dream/log.ts {{ args }}
