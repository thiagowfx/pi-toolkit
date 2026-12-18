#!/usr/bin/env bash
# Typechecks extensions against the types of the installed pi, so calls to
# APIs that do not exist (in the types or at runtime) fail at commit time.
#
# The repo has no package.json dependencies; the script links the pi
# packages and typebox from the installed pi into a gitignored scratch
# node_modules. npx caches the typescript package under that same dir.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

version="$(pi --version 2>/dev/null || true)"
pi_nm="$HOME/.pi/versions/$version/app/node_modules"
if [[ -z "$version" || ! -d "$pi_nm" ]]; then
	# Fall back to the most recently installed version.
	pi_nm="$(ls -dt "$HOME"/.pi/versions/*/app/node_modules 2>/dev/null | head -1 || true)"
fi
if [[ -z "$pi_nm" || ! -d "$pi_nm" ]]; then
	echo "typecheck: no installed pi found under ~/.pi/versions" >&2
	exit 1
fi

mkdir -p node_modules/@earendil-works
for p in pi-ai pi-coding-agent pi-tui; do
	ln -sfn "$pi_nm/@earendil-works/$p" "node_modules/@earendil-works/$p"
done
ln -sfn "$pi_nm/typebox" node_modules/typebox

export npm_config_cache="$PWD/node_modules/.npmcache"
npx -y -p typescript@5.9.3 tsc --noEmit --strict \
	--module nodenext --moduleResolution nodenext \
	--target es2023 --lib es2023 --skipLibCheck \
	extensions/*/index.ts
