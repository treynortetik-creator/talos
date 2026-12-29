#!/usr/bin/env bash
# Tests install.sh's wait for the relay (relay-wait.mjs): a Mac install must not land before the relay serves the same build or
# a newer one. A stub /healthz on this machine plays the relay, a temp HOME holds the Mac's Talos settings, a throwaway git repo
# gives the builds an order, and throwaway ad-hoc signed bundles are installed into temp folders. Stub `osascript`/`open`: no
# real Talos is asked anything and nothing is opened. Usage: relay-wait-test.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
INSTALL="$HERE/install.sh"
T="$(mktemp -d "${TMPDIR:-/tmp}/talos relay wait.XXXXXX")"
SERVER_PID=""
cleanup() { [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export HOME="$T/home"; mkdir -p "$HOME"
unset TALOS_APP_HOME
export TALOS_RELAY_WAIT_INTERVAL=0.2 TALOS_RELAY_WAIT_LIMIT=3
fails=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fails=$((fails + 1)); }

# Three commits in order: OLD, BUILD (what is installed), NEW.
REPO="$T/repo"
git init -q "$REPO"
gc() { git -C "$REPO" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m "$1"; git -C "$REPO" rev-parse --short=7 HEAD; }
OLD="$(gc old)"; BUILD_SHA="$(gc build)"; NEW="$(gc new)"
# SIDE: a commit off OLD, on another line than BUILD (an unlanded branch, or a relay deployed from one).
SIDE="$(git -C "$REPO" -c user.name=t -c user.email=t@example.com commit-tree "$OLD^{tree}" -p "$OLD" -m side | cut -c1-7)"

mk_app() {  # mk_app <dir> [git sha]
  mkdir -p "$1/Contents/MacOS"
  cp /usr/bin/true "$1/Contents/MacOS/Talos"
  cat > "$1/Contents/Info.plist" <<P
<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>app.talos.desktop</string><key>CFBundleExecutable</key><string>Talos</string><key>CFBundlePackageType</key><string>APPL</string><key>TalosCheckout</key><string>$REPO</string></dict></plist>
P
  [ -z "${2:-}" ] || plutil -replace TalosGitSha -string "$2" "$1/Contents/Info.plist"
  codesign --force -s - "$1" 2>/dev/null
}
APP="$T/build/Talos.app"; mk_app "$APP" "$BUILD_SHA"

STUB="$T/stub"; mkdir -p "$STUB"
cat > "$STUB/osascript" <<'S'
#!/bin/bash
case "$2" in *"is running"*) echo false ;; esac
S
printf '#!/bin/bash\necho "open $*" >> "%s/open.log"\n' "$T" > "$STUB/open"
chmod +x "$STUB/osascript" "$STUB/open"
export PATH="$STUB:$PATH"

# The stub relay: answers /healthz with the file $T/answer (first line the status, the rest the body); counts requests.
ANSWER="$T/answer" HITS="$T/hits"
cat > "$T/server.mjs" <<'S'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
const [answer, hits, portFile] = process.argv.slice(2)
const srv = createServer((req, res) => {
  const [status, ...body] = readFileSync(answer, 'utf8').split('\n')
  appendFileSync(hits, `${req.url}\n`)
  res.writeHead(Number(status), { 'content-type': 'application/json' })
  res.end(body.join('\n'))
})
srv.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(srv.address().port)))
S
answer() { printf '%s\n%s' "$1" "$2" > "$ANSWER.tmp" && mv "$ANSWER.tmp" "$ANSWER"; }
answer 200 '{"ok":true,"version":"x"}'
: > "$HITS"
node "$T/server.mjs" "$ANSWER" "$HITS" "$T/port" & SERVER_PID=$!
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
PORT="$(cat "$T/port")"
[ -n "$PORT" ] || { echo "the stub relay did not start" >&2; exit 2; }
CFG="$HOME/Library/Application Support/Talos"
relay() { mkdir -p "$CFG"; printf '{"relay_url":"%s","keep":"me"}' "$1" > "$CFG/desktop.json"; }
ALL="$T/all-output"; : > "$ALL"
n=0
# inst <args...>: runs install.sh into a fresh folder; sets RC, OUT, D.
inst() {
  n=$((n + 1)); D="$T/dest$n"
  OUT="$(bash "$INSTALL" --dest "$D" --no-open "$@" 2>&1)"; RC=$?
  printf '%s\n' "$OUT" >> "$ALL"
}
has() { case "$OUT" in *"$1"*) return 0 ;; esac; return 1; }
installed() { [ -d "$D/Talos.app" ]; }
hits() { wc -l < "$HITS" | tr -d ' '; }
wait_for_request() {
  for _ in {1..100}; do
    [ ! -s "$HITS" ] || return 0
    sleep 0.05
  done
  return 1
}

echo "relay wait"
relay "http://127.0.0.1:$PORT"

answer 200 "{\"ok\":true,\"version\":\"$BUILD_SHA\"}"
inst --app "$APP"
[ "$RC" = 0 ] && installed && ok "same version: installs" || bad "same version: rc=$RC $OUT"

# On another line than the build: stops at once, never waits out the limit.
answer 200 "{\"ok\":true,\"version\":\"$SIDE\"}"; : > "$HITS"
inst --app "$APP"
[ "$RC" = 8 ] && ! installed \
  && ok "relay on another line: stops (8)" || bad "diverged: rc=$RC hits=$(hits) $OUT"
# The bundle is rebuilt while install.sh waits: the commit it checked is no longer the one it would install.
CHG="$T/chg/Talos.app"; mk_app "$CHG" "$BUILD_SHA"
answer 200 "{\"ok\":true,\"version\":\"$OLD\"}"
: > "$HITS"
( wait_for_request || exit 1
  plutil -replace TalosGitSha -string "$OLD" "$CHG/Contents/Info.plist"; codesign --force -s - "$CHG" 2>/dev/null
  answer 200 "{\"ok\":true,\"version\":\"$NEW\"}" ) & LATER=$!
inst --app "$CHG"
wait "$LATER" || bad "the first relay request never arrived"
[ "$RC" = 8 ] && ! installed && ok "a bundle rebuilt during the wait: stops (8)" || bad "changed bundle: rc=$RC $OUT"

# Older for the whole wait: stops, nothing changes. While it waits, no process carries the address on its command line.
answer 200 "{\"ok\":true,\"version\":\"$OLD\"}"
: > "$HITS"
D="$T/keep"
TALOS_RELAY_WAIT_LIMIT=1 bash "$INSTALL" --app "$APP" --dest "$D" --no-open > "$T/timeout" 2>&1 & IPID=$!
wait_for_request || bad "installer did not check the relay"
PS="$(ps -o args= -g "$(ps -o pgid= -p $$ | tr -d ' ')")"
wait "$IPID"; RC=$?
cat "$T/timeout" >> "$ALL"
[ "$RC" = 8 ] && [ ! -e "$D" ] || bad "installed ahead of the relay (exit $RC)"
case "$PS" in *"$PORT"*) bad "a process command line carries the relay address" ;; *) ok "no process command line carries the relay address" ;; esac
for a in '200|{"ok":true,"version":"--upload-pack=touch HACKED"}' "200|{\"ok\":true,\"version\":\"$OLD\\u001b[2J\"}"; do
  answer "${a%%|*}" "${a#*|}"
  inst --app "$APP"
  if [ "$RC" = 8 ] && ! installed && ! has "upload-pack" && [ ! -e HACKED ] && [ ! -e "$REPO/HACKED" ]; then
    ok "bad answer stops (8): ${a#*|}"
  else bad "bad answer ${a#*|}: rc=$RC $OUT"; fi
done
case "$(cat "$ALL")" in *$'\033'*) bad "a control character from the relay reached the output" ;; *) ok "no control character from the relay reaches the output" ;; esac
# Where the address comes from: the placeholder or "auto" falls back to bridge.env, as the app does; nothing set = not paired.
answer 200 "{\"ok\":true,\"version\":\"$BUILD_SHA\"}"; : > "$HITS"
mkdir -p "$T/apphome"
printf '# bridge\nexport TALOS_APP_RELAY_URL="http://127.0.0.1:%s" # here\n' "$PORT" > "$T/apphome/bridge.env"
printf '{"relay_url":"auto","env":{"TALOS_APP_HOME":"%s"}}' "$T/apphome" > "$CFG/desktop.json"; : > "$HITS"
inst --app "$APP"
[ "$RC" = 0 ] && installed && [ "$(hits)" -ge 1 ] && ok "desktop.json env TALOS_APP_HOME: reads that bridge.env" || bad "env app home: rc=$RC hits=$(hits) $OUT"

rm -rf "$CFG" "$T/apphome"; : > "$HITS"
relay "http://127.0.0.1:$PORT"
# Node is needed only when a relay may be set: a Mac that was never paired installs with no node at all (a clean Mac), and one with a
# relay but no node installs too, saying the relay's version was not checked. An app install never fails for want of node.
NONODE="$STUB:/usr/bin:/bin:/usr/sbin:/sbin"
if PATH="$NONODE" command -v node >/dev/null; then echo "  skip node-missing cases: a node is in /usr/bin"
else
  : > "$HITS"
  n=$((n + 1)); D="$T/dest$n"
  OUT="$(PATH="$NONODE" bash "$INSTALL" --app "$APP" --dest "$D" --no-open 2>&1)"; RC=$?; printf '%s\n' "$OUT" >> "$ALL"
  [ "$RC" = 0 ] && installed && [ "$(hits)" = 0 ] && has "node was not found, so the relay's version was not checked; installing anyway" \
    && ok "relay set, no node: installs (0) and says the relay's version was not checked" || bad "no node, relay set: rc=$RC $OUT"
  rm -rf "$CFG"
  n=$((n + 1)); D="$T/dest$n"
  OUT="$(PATH="$NONODE" bash "$INSTALL" --app "$APP" --dest "$D" --no-open 2>&1)"; RC=$?; printf '%s\n' "$OUT" >> "$ALL"
  [ "$RC" = 0 ] && installed && has "no relay is set" && ! has "node" \
    && ok "no relay, no node (a clean Mac): installs (0), says the wait is skipped, never mentions node" || bad "no node, no relay: rc=$RC $OUT"
  relay "http://127.0.0.1:$PORT"
fi
relay "http://relay.invalid.test:$PORT"
inst --app "$APP"
[ "$RC" = 8 ] && ! installed && ok "plain http to another machine is refused (8)" || bad "http non-loopback: rc=$RC $OUT"

# A public clone (the squashed public repo): the app and the relay name PRIVATE commits it does not have, and each snapshot
# commit names its private commit in a `Talos-Source:` trailer. They are compared through those trailers.
relay "http://127.0.0.1:$PORT"
PUB="$T/public"; git init -q "$PUB"
full() { git -C "$REPO" rev-parse "$1"; }
pc() { git -C "$PUB" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m "$1" -m "Talos-Source: $2"; }
pc "snapshot old" "$(full "$OLD")"; pc "snapshot build" "$(full "$BUILD_SHA")"; pc "snapshot new" "$(full "$NEW")"
PAPP="$T/pub/Talos.app"; ( REPO="$PUB"; mk_app "$PAPP" "$(full "$BUILD_SHA" | cut -c1-9)" )
answer 200 "{\"ok\":true,\"version\":\"$NEW\"}"
inst --app "$PAPP"
[ "$RC" = 0 ] && installed && ok "public clone, relay on a newer snapshot's private commit: installs" || bad "public newer: rc=$RC $OUT"
answer 200 "{\"ok\":true,\"version\":\"$OLD\"}"
TALOS_RELAY_WAIT_LIMIT=0.5 inst --app "$PAPP"
[ "$RC" = 8 ] && ! installed && ok "public clone, relay on an older snapshot's private commit: waits, stops (8)" || bad "public older: rc=$RC $OUT"
case "$(cat "$ALL")" in
  *"$PORT"* | *127.0.0.1* | *relay.invalid* | *relay.example*) bad "the relay address appears in the output" ;;
  *) ok "the relay address never appears in the output ($(wc -l < "$ALL" | tr -d ' ') lines checked)" ;;
esac
[ ! -e "$T/open.log" ] && ok "nothing was opened" || bad "something was opened: $(cat "$T/open.log")"

if [ "$fails" -gt 0 ]; then echo "relay-wait-test: $fails failing" >&2; exit 1; fi
echo "relay-wait-test: all passed"
