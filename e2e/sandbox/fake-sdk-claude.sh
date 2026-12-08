#!/bin/sh
# Launcher for fake-sdk-claude.ts: install it as `claude` in a folder that also holds fake-sdk-claude.ts, and put that folder
# first on PATH (with TALOS_SANDBOX_ROOT set). Runs the stand-in with Bun if there is one, else Node 24.
here=$(cd "$(dirname "$0")" && pwd)
if command -v bun >/dev/null 2>&1; then exec bun "$here/fake-sdk-claude.ts" "$@"; fi
exec node --experimental-transform-types --disable-warning=ExperimentalWarning "$here/fake-sdk-claude.ts" "$@"
