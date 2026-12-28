#!/usr/bin/env bash
# check-bridge-alone.sh [<commit>]: does the bridge stand alone, as on a person's Mac? There only the bridge's own packages are installed,
# while on our machines everything is, so code that needs the web app's or the relay's packages stops setup on a new Mac and nowhere else.
# It unpacks the commit (HEAD) into an empty folder, installs with the installer's own command (js_install, scripts/install-js.sh: the
# Mac app's flags), then does what setup does: `install-mcp`, a start of the bridge that lists its tools, the supervisor's code (`status`,
# which only reads), and last every import of every source file, for the parts that load later. A few seconds, and the network for the packages.
# Everything runs with a made-up home and an empty environment. Nothing outside the temp folder is written.
set -uo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
fail() { echo "bridge-alone: $1" >&2; exit 1; }
BUN="$(command -v bun)" || fail "bun is needed"
SHA="$(git -C "$REPO" rev-parse --verify "${1:-HEAD}^{commit}")" || fail "no such commit"
# An import looks through every folder above for packages, and a Mac has none there: what is found by accident would hide what is missing. A CI
# job's TMPDIR can lie in a home folder that has some, so /tmp is next.
packages_above() { # packages_above <real path>: the node_modules in a folder above it, if any
  local d="$1"
  while [ "$d" != / ]; do d="$(dirname "$d")"; [ ! -e "${d%/}/node_modules" ] || { echo "${d%/}/node_modules"; return 0; }; done
  return 1
}
for base in "${TMPDIR:-/tmp}" /tmp; do
  T="$(mktemp -d "$base/bridge-alone.XXXXXX")" || fail "no temp folder"
  T="$(cd "$T" && pwd -P)" # its real path
  above="$(packages_above "$T")" || break
  rmdir "$T"
done
[ -z "$above" ] || fail "$above lies above the temp folder, so a missing package could be found there; set TMPDIR to another folder"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/tree" "$T/home/agent" "$T/home/tmp" "$T/bin" || fail "no temp folder"
ln -s "$BUN" "$T/bin/bun"
# no real Claude, Keychain or login item is reached by name
for c in claude tmux security launchctl; do printf '#!/bin/sh\nexit 1\n' > "$T/bin/$c" && chmod +x "$T/bin/$c"; done
git -C "$REPO" archive "$SHA" | tar -x -C "$T/tree" || fail "could not unpack ${SHA:0:10}"
alone() { # alone <seconds> <command...>: with nothing of this Mac's or this shell's environment
  (cd "$T/tree" && exec env -i PATH="$T/bin:/usr/bin:/bin" HOME="$T/home" TMPDIR="$T/home/tmp" TALOS_APP_HOME="$T/home/talos" \
    TALOS_AGENT_DIR="$T/home/agent" CLAUDE_CONFIG_DIR="$T/home/claude" TALOS_JS_RUNTIME=bun TALOS_INSTALL_OS=Darwin \
    TALOS_INBOX_ROOT="$T/home/inbox" TALOS_APP_CHRONOS_AUTODISCOVER=off TALOS_TEST_ROOT="$T" TALOS_EXPLAINER=off \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 ${https_proxy:+https_proxy="$https_proxy"} REPO="$T/tree" T="$T" perl -e 'alarm shift; exec @ARGV or exit 127' "$@")
}
step() { # step <what> <seconds> <command...>
  local what="$1"
  shift
  alone "$@" > "$T/log" 2>&1 || { cat "$T/log" >&2; fail "$what failed"; }
  echo "bridge-alone: ok: $what"
}
CLI=(bun --no-env-file run "$T/tree/apps/bridge/src/cli.ts")
step "the packages a Mac gets" 300 bash -c '. scripts/install-js.sh && js_install'
[ ! -e "$T/tree/apps/web/node_modules" ] || fail "the web app's packages came too, so this is not what a Mac gets"
step "install-mcp (setup's step 5 of 7)" 60 "${CLI[@]}" install-mcp --agent-dir "$T/home/agent"
step "the bridge's settings" 60 "${CLI[@]}" init
# shellcheck disable=SC2016 # JavaScript, not shell
step "the bridge starts and lists its tools" 60 bun --no-env-file -e '
  const p = Bun.spawn(["bun", "--no-env-file", "run", process.env.T + "/tree/apps/bridge/src/server.ts"], {
    stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env, TALOS_APP_BRIDGE: "1" },
  })
  const say = (m) => { p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n"); p.stdin.flush() }
  setTimeout(() => p.kill(), 45000).unref()
  say({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "0" } } })
  let text = "", tools = 0
  for await (const part of p.stdout) {
    text += Buffer.from(part)
    const lines = text.split("\n")
    text = lines.pop()
    for (const m of lines.filter(Boolean).map((l) => JSON.parse(l))) {
      if (m.id === 1) { say({ method: "notifications/initialized" }); say({ id: 2, method: "tools/list" }) }
      if (m.id === 2) tools = m.result?.tools?.length ?? 0
    }
    if (tools) break
  }
  p.kill()
  await p.exited
  if (!tools) { console.error("the bridge gave no tools"); process.exit(1) }'
alone 60 "${CLI[@]}" supervise status > "$T/log" 2>&1
grep -q "no supervisor has run yet" "$T/log" || { cat "$T/log" >&2; fail "the supervisor's code failed"; }
echo "bridge-alone: ok: the supervisor's code loads"
# shellcheck disable=SC2016 # JavaScript, not shell
step "every source file finds what it imports" 60 bun --no-env-file -e '
  const { dirname } = require("node:path")
  const ts = new Bun.Transpiler({ loader: "ts" })
  const todo = [...new Bun.Glob("apps/bridge/src/**/*.ts").scanSync({ absolute: true })]
  const seen = new Set(todo)
  let bad = todo.length < 100
  for (const f of todo) // grows: a file outside node_modules is followed too
    for (const { path } of ts.scanImports((await Bun.file(f).text()).replace(/^#!.*/, ""))) {
      if (path === "bun" || /^(bun|node):/.test(path)) continue
      let at
      try { at = Bun.resolveSync(path, dirname(f)) } catch { console.error(`${f}: cannot find ${path}`); bad = true; continue }
      if (/\.ts$/.test(at) && !at.includes("/node_modules/") && !seen.has(at)) { seen.add(at); todo.push(at) }
    }
  if (bad) process.exit(1)
  console.log(`${todo.length} files`)'
echo "bridge-alone: ${SHA:0:10} stands alone"
