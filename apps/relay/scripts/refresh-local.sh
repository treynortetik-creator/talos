#!/bin/bash
# refresh-local.sh: after an update, build the web app and the relay of this checkout again and restart this Mac's own relay
# (`talos-app relay-local`), which serves the built files. The Mac app's auto-update-apply.sh calls it last; you can run it by hand.
# Nothing happens when this Mac runs no relay from this checkout. It says one line when it did something or could not, and ALWAYS exits 0:
# a relay that was not refreshed never fails the update.
# Both built folders are set aside first. A build that fails, or a new relay that does not answer, puts them back (and restarts the relay
# if it had been restarted). A run that was killed leaves them set aside, and the next run goes back to those.
set -u
ROOT="$(cd "$(dirname "$0")/../../.." && pwd -P)" || exit 0
PLIST="${HOME:-}/Library/LaunchAgents/com.talos.relay-local.plist"
SERVICE="gui/$(/usr/bin/id -u)/com.talos.relay-local"
LAUNCHCTL="${TALOS_LAUNCHCTL:-/bin/launchctl}"   # a test gives its own
WEB="$ROOT/apps/web/dist" RELAY="$ROOT/apps/relay/dist"
# In the relay's dist: git and the updater leave that folder alone, and its build does not empty it (the web app's does). A whole copy only:
# it is made, and removed, under the name with .part.
BEFORE="$RELAY/before"
ANSWER_S=90   # as `relay-local install` waits (START_WAIT_MS)
value() { /usr/libexec/PlistBuddy -c "Print :$1" "$PLIST" 2>/dev/null; }
pid() { "$LAUNCHCTL" print "$SERVICE" 2>/dev/null | /usr/bin/sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\)$/\1/p' | /usr/bin/head -1; }
set_aside() {
  local f
  /bin/rm -rf "$BEFORE.part" && /bin/mkdir -p "$WEB" "$BEFORE.part/relay" && /bin/cp -Rpc "$WEB" "$BEFORE.part/web" || return 1
  for f in "$RELAY"/*; do
    case "$f" in "$BEFORE"*) continue ;; esac
    /bin/cp -Rpc "$f" "$BEFORE.part/relay/" || return 1
  done
  /bin/mv "$BEFORE.part" "$BEFORE"
}
drop() { /bin/mv "$BEFORE" "$BEFORE.part" && /bin/rm -rf "$BEFORE.part"; }
put_back() {
  /bin/rm -rf "$WEB" && /bin/mkdir -p "$WEB" "$BEFORE/web" "$BEFORE/relay" && /bin/cp -Rpc "$BEFORE/web/." "$WEB/" || return 1
  /usr/bin/find "$RELAY" -mindepth 1 -maxdepth 1 ! -name 'before*' -exec /bin/rm -rf {} + && /bin/cp -Rpc "$BEFORE/relay/." "$RELAY/"
}
# Restart, and wait until the relay answers: another process than before, so an old one that is still closing does not count.
restart() {
  local old now until
  old="$(pid)"
  "$LAUNCHCTL" kickstart -k "$SERVICE" >/dev/null 2>&1 || return 1
  until=$((SECONDS + ANSWER_S))
  while [ "$SECONDS" -lt "$until" ]; do
    now="$(pid)"
    [ -n "$now" ] && [ "$now" != "$old" ] && /usr/bin/curl -qfs --noproxy '*' -m 3 -o /dev/null "http://127.0.0.1:$PORT/healthz" && [ "$(pid)" = "$now" ] && return 0
    /bin/sleep 1
  done
  return 1
}
no() {
  trap '' TERM INT HUP
  if [ -d "$BEFORE" ]; then
    put_back || { echo "relay: this Mac's own relay could not be updated ($1), and its version before could not be put back; the next update tries again"; exit 0; }
    # the copy stays until the relay answers again: the next run then still has it
    if [ -e "$BEFORE/restarted" ] && ! restart; then echo "relay: this Mac's own relay does not answer ($1); its version before was put back"; exit 0; fi
    drop
  fi
  echo "relay: this Mac's own relay still runs the version before ($1)"; exit 0
}
# no relay to refresh here: only what a killed run left is put right
none() { [ ! -d "$BEFORE" ] || { put_back && drop; }; exit 0; }

# one run at a time: a second would take the first one's half-built folders for a killed run's
if [ "${1:-}" != --locked ]; then
  [ -f "$PLIST" ] || [ -d "$BEFORE" ] || exit 0
  /bin/mkdir -p "$RELAY" && /usr/bin/lockf -k -s -t 0 "$RELAY/before.lock" /bin/bash "$0" --locked
  [ $? != 75 ] || echo "relay: this Mac's own relay is being updated already"
  exit 0
fi
[ -f "$PLIST" ] || none
[ "$(cd "$(value WorkingDirectory)" 2>/dev/null && pwd -P)" = "$ROOT/apps/relay" ] || none
# only a relay that launchd runs from this very file: one that is off stays off
"$LAUNCHCTL" print "$SERVICE" 2>/dev/null | /usr/bin/grep -qF "path = $PLIST" || none
PORT="$(value EnvironmentVariables:PORT)"
trap 'no "it was stopped"' TERM INT HUP
NODE="$(value ProgramArguments:0)"
[ -x "$NODE" ] || no "its Node is gone"
case "$PORT" in ''|*[!0-9]*) no "its port could not be read" ;; esac
PATH="$(dirname "$NODE"):$PATH"; export PATH
# the one native package: without it the new relay could not start
( cd "$ROOT/apps/relay" && "$NODE" -e 'new (require("better-sqlite3"))(":memory:").close()' ) </dev/null 2>/dev/null || no "its database package is missing"
[ -d "$BEFORE" ] || set_aside || no "its files could not be set aside"
( cd "$ROOT/apps/web" && NODE_ENV=production "$NODE" node_modules/vite/bin/vite.js build && "$NODE" precompress.mjs ) </dev/null >/dev/null || no "the web app could not be built"
( cd "$ROOT/apps/relay" && "$NODE" scripts/build.mjs ) </dev/null >/dev/null || no "the relay could not be built"
: > "$BEFORE/restarted" || no "its files could not be set aside"
restart || no "the new one did not answer"
trap '' TERM INT HUP
drop
echo "relay: this Mac's own relay was updated too"
exit 0
