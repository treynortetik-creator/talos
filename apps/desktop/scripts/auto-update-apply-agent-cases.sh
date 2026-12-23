#!/usr/bin/env bash
# The agent-folder cases of auto-update-apply-test.sh: after an update moved the kit's `current`, every known agent folder gets the new release's
# Talos files, hook list, migrations and .talos-version. Not run alone: the kit cases source it at their end (it needs that file's stubs, fresh, prepare, swap, res, ok and
# bad, and $T $HOME $SRC $ORIGIN $STUBLOG $DEST). The kit is this repo's real one, installed by its own install.sh into temp folders.
REALKIT="$HERE/../../kit"; AV="$HOME/.local/share/talos/kit"; AH="$HOME/.config/talos/app"
kitcopy() {  # kitcopy <dst> <version>: the real kit with that version; the updater's "account home" is the test's HOME (it reads the passwd entry, which a test can not move)
  rm -rf "$1"; mkdir -p "$1"; ( cd "$REALKIT" && tar -cf - --exclude __pycache__ . ) | ( cd "$1" && tar -xf - ); echo "$2" > "$1/VERSION"
  sed -i.bak 's|^    return pwd.getpwuid(os.getuid()).pw_dir$|    return os.environ["HOME"]|' "$1/scripts/_update_common.py"; rm -f "$1/scripts/_update_common.py.bak"
  grep -q '^    return os.environ\["HOME"\]$' "$1/scripts/_update_common.py" || bad "kitcopy: the account home line of _update_common.py was not rewritten"
}
OLDKIT="$T/kit-old"; kitcopy "$OLDKIT" 1.2.2-old
# the release: the new kit, whose wiki/README.md, an example and the hook list changed, and one migration that fails for a folder named agent-bad and is slow for agent-slow
( cd "$SRC" && git checkout -q main )
kitcopy "$SRC/kit" 9.9.20-kit; stub_install N
echo "The new release's words." >> "$SRC/kit/wiki/README.md"; echo "a new example" > "$SRC/kit/wiki/examples/new-example.md"
printf '#!/usr/bin/env python3\nprint("{}")\n' > "$SRC/kit/hooks/new-guard.py"; chmod +x "$SRC/kit/hooks/new-guard.py"
python3 - "$SRC/kit/templates/dot-claude/settings.json" <<'PY'
import json, sys
p = sys.argv[1]; s = json.load(open(p))
s["hooks"].setdefault("UserPromptSubmit", []).append({"hooks": [{"type": "command", "command": 'python3 "$CLAUDE_PROJECT_DIR/hooks/new-guard.py"'}]})
json.dump(s, open(p, "w"), indent=2)
PY
printf '#!/usr/bin/env bash\nup() { case "$TALOS_AGENT" in *agent-bad) return 1;; *agent-slow) : > "$HOME/migrating"; sleep 30;; esac; }\ndown() { :; }\n' > "$SRC/kit/migrations/209901010000-later.sh"
git -C "$SRC" add -A -f kit; git -C "$SRC" add -A; git -C "$SRC" commit -qm N; N="$(git -C "$SRC" rev-parse HEAD)"; git -C "$SRC" push -q "$ORIGIN" "$N:refs/tags/v9.9.20"
# the release after it: the same files changed again, and the migration works for every folder
echo 9.9.21-kit > "$SRC/kit/VERSION"; echo "Words of the release after." >> "$SRC/kit/wiki/README.md"; echo "a newer example" > "$SRC/kit/wiki/examples/new-example.md"
printf '#!/usr/bin/env bash\nup() { :; }\ndown() { :; }\n' > "$SRC/kit/migrations/209901010000-later.sh"
git -C "$SRC" add -A -f kit; git -C "$SRC" commit -qm N2; N2="$(git -C "$SRC" rev-parse HEAD)"; git -C "$SRC" push -q "$ORIGIN" "$N2:refs/tags/v9.9.21"
# what the app takes for "only agent folders": the start of the warning, read from the app's own source, so the two can not drift apart
FOLDERS_START="$(sed -n 's/^ *public static let foldersWarningStart = "\(.*\)"$/\1/p' "$HERE/Sources/TalosDesktopCore/AutoUpdate.swift")"
folders_only() { [ -n "$FOLDERS_START" ] && case "$(ares)" in *"\"kit_warning\":\"$FOLDERS_START"*) true;; *) false;; esac; }

known() {  # known <n> <folder>: what the bridge saves after a healthy start (last-good), the only list of agent folders there is
  mkdir -p "$AH/last-good/2026010100000000$1Z"; printf '{"v":1,"agent_dir":"%s","saved_at":"2026-01-01T00:00:00.000Z","files":[],"source":"start"}\n' "$2" > "$AH/last-good/2026010100000000$1Z/meta.json"
}
aworld() {  # aworld <folder name>...: the old release sealed and `current`, and an agent folder installed from it for each name (known to the app)
  chmod -R u+w "$HOME" 2>/dev/null; rm -rf "$HOME"; mkdir -p "$HOME" "$AH/auto-update"; local n=0 a
  for a in "$@"; do
    bash "$OLDKIT/install.sh" --agent-dir "$HOME/$a" --no-chronos >"$T/kit-install.log" 2>&1 || bad "aworld: the old kit's install.sh failed for $a: $(tail -3 "$T/kit-install.log")"
    n=$((n + 1)); known "$n" "$HOME/$a"
  done
}
aswap() {  # the app's own arguments: the result file is <app home>/auto-update/result.json, and nothing in the environment names the app home
  fresh; REL="${TO:-$N}" prepare >/dev/null; : > "$STUBLOG"
  bash "$APPLY" --swap --checkout "$T/co" --commit "${TO:-$N}" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" --result "$AH/auto-update/result.json" "$@" >"$T/out.log" 2>&1
}
ares() { cat "$AH/auto-update/result.json" 2>/dev/null; }
ver() { sed -n 's/^version=//p' "$HOME/$1/.talos-version"; }
files_match() { ( cd "$AV/releases/9.9.20-kit/talos-kit/agent-files" && find . -type f ) | while IFS= read -r f; do cmp -s "$AV/releases/9.9.20-kit/talos-kit/agent-files/$f" "$HOME/$1/$f" || echo "$f"; done; }
snap() { ( cd "$HOME/$1" && find . -type f ! -name '*.pyc' -exec cksum {} + | sort -k3; readlink hooks scripts ); }

aworld agent-a agent-b
echo "owner words" > "$HOME/agent-a/memory/note.md"; echo "owner persona" > "$HOME/agent-a/CLAUDE.md"; echo "my own edit" >> "$HOME/agent-a/wiki/README.md"
[ "$(ver agent-a)" = 1.2.2-old ] && [ "$(readlink "$AV/current")" = releases/1.2.2-old ] || bad "agent cases setup: $(ver agent-a), current $(readlink "$AV/current")"
aswap; rc=$?
[ "$rc" = 0 ] && [ "$(readlink "$AV/current")" = releases/9.9.20-kit ] && [ "$(ares)" = '{"v":1,"ok":true,"step":"swap"}' ] || bad "agent folders: exit $rc, result $(ares), out: $(tail -5 "$T/out.log")"
for a in agent-a agent-b; do
  [ "$(ver "$a")" = 9.9.20-kit ] && [ -z "$(files_match "$a")" ] && grep -q "^The new release's words" "$HOME/$a/wiki/README.md" && [ -f "$HOME/$a/wiki/examples/new-example.md" ] \
    && ok "self-update: $a's Talos files and .talos-version are the new kit release's" || bad "$a was left behind: version $(ver "$a"), files that differ: $(files_match "$a" | tr '\n' ' '), out: $(tail -5 "$T/out.log")"
  grep -q 'hooks/new-guard.py' "$HOME/$a/.claude/settings.json" && grep -q '^migration=209901010000-later' "$HOME/$a/.talos-version" && ok "...and $a's hook list and migrations are" || bad "$a: hook list or migration not applied: $(cat "$HOME/$a/.talos-version")"
done
[ "$(cat "$HOME/agent-a/memory/note.md")" = "owner words" ] && [ "$(cat "$HOME/agent-a/CLAUDE.md")" = "owner persona" ] && grep -q '^my own edit' "$HOME/agent-a/wiki/README.md.bak-update-9.9.20-kit" && [ ! -e "$HOME/agent-b/wiki/README.md.bak-update-9.9.20-kit" ] \
  && ok "self-update: the owner's files are untouched, and an edited Talos file is kept beside the new one" || bad "owner files after the update: $(ls "$HOME/agent-a/wiki")"
[ ! -e "$AH/agent-request.json" ] && ok "self-update: no second restart of the agent is asked for" || bad "a restart was requested after the self-update"
s0="$(snap agent-a)"; : > "$T/out.log"; aswap; rc=$?
[ "$rc" = 0 ] && [ "$(snap agent-a)" = "$s0" ] && [ "$(ares)" = '{"v":1,"ok":true,"step":"swap"}' ] && ok "a second update with the same kit changes nothing in the folder" || bad "second update: exit $rc, result $(ares), $(diff <(echo "$s0") <(snap agent-a) | head -5)"

# one folder whose migration fails: the others still follow, that one is undone, and the update is ok with a kit_warning that names no path
aworld agent-bad agent-c; m0="$(cat "$HOME/agent-bad/.talos-version")"; h0="$(cksum < "$HOME/agent-bad/.claude/settings.json")"
aswap; rc=$?
[ "$rc" = 0 ] && [ "$(ver agent-c)" = 9.9.20-kit ] && [ -z "$(files_match agent-c)" ] && [ "$(cat "$HOME/agent-bad/.talos-version")" = "$m0" ] && [ "$(cksum < "$HOME/agent-bad/.claude/settings.json")" = "$h0" ] \
  && ok "one folder that can not follow is undone, and the next one still follows" || bad "failing folder: exit $rc, agent-c $(ver agent-c), agent-bad $(cat "$HOME/agent-bad/.talos-version"), out: $(tail -8 "$T/out.log")"
[ "$(ares)" = '{"v":1,"ok":true,"step":"swap","kit_warning":"not every agent folder could be brought up to the new kit release; the lines above in the update log say which and what to run"}' ] \
  && folders_only && grep -qF "talos update --agent '$(cd "$HOME" && pwd -P)/agent-bad'" "$T/out.log" && head_is "$N" && ok "...the update still counts, with a kit_warning, and the log names the folder and the command" || bad "failing folder: result $(ares), out: $(tail -8 "$T/out.log")"


# a failed folder has its Talos files put back as they were (not the new release's), so the next update finds nothing of the new release there and
# makes no backup. A file the owner did edit in between is still kept.
aworld agent-bad my-agent-bad; aswap; b0="$(cksum < "$HOME/agent-bad/wiki/README.md")"
[ "$(ver agent-bad)" = 1.2.2-old ] && [ "$b0" != "$(cksum < "$AV/releases/9.9.20-kit/talos-kit/agent-files/wiki/README.md")" ] && [ -z "$(find "$HOME/agent-bad" -name '*.md.bak-*')" ] || bad "failed folder setup: $(ver agent-bad), README is the new release's, or a backup is left: $(find "$HOME/agent-bad" -name '*.bak-*')"
echo "edited in between" >> "$HOME/my-agent-bad/wiki/README.md"; TO="$N2" aswap; rc=$?
[ "$rc" = 0 ] && [ "$(ver agent-bad)" = 9.9.21-kit ] && grep -q '^Words of the release after' "$HOME/agent-bad/wiki/README.md" && [ -z "$(find "$HOME/agent-bad" -name '*.md.bak-*')" ] && [ "$(ares)" = '{"v":1,"ok":true,"step":"swap"}' ] \
  && ok "a folder that failed once follows the next release, with no backup of files nobody edited" || bad "after a failed folder: exit $rc, $(ver agent-bad), backups: $(find "$HOME/agent-bad" -name '*.md.bak-*'), out: $(tail -8 "$T/out.log")"
[ "$(ver my-agent-bad)" = 9.9.21-kit ] && [ "$(cd "$HOME/my-agent-bad" && find . -name '*.md.bak-*')" = ./wiki/README.md.bak-update-9.9.21-kit ] && grep -q '^edited in between' "$HOME/my-agent-bad/wiki/README.md.bak-update-9.9.21-kit" \
  && ok "...and a file edited since the failed update is kept beside the new one, that file only" || bad "edited after a failed update: $(cd "$HOME/my-agent-bad" && find . -name '*.bak-*')"

# settings.json that is a link (into a dotfiles repo) stays a link, and the file it leads to gets the hook list; a failed folder has its bytes back there
aworld agent-a agent-bad; mkdir "$HOME/dotfiles"
for a in agent-a agent-bad; do mv "$HOME/$a/.claude/settings.json" "$HOME/dotfiles/$a.json"; ln -s "../../dotfiles/$a.json" "$HOME/$a/.claude/settings.json"; done
h0="$(cksum < "$HOME/dotfiles/agent-bad.json")"; aswap; rc=$?
[ "$rc" = 0 ] && [ "$(readlink "$HOME/agent-a/.claude/settings.json")" = ../../dotfiles/agent-a.json ] && grep -q 'hooks/new-guard.py' "$HOME/dotfiles/agent-a.json" \
  && ok "a linked settings.json stays a link, and the linked file has the new hook list" || bad "linked settings.json: exit $rc, $(ls -l "$HOME/agent-a/.claude/settings.json"), out: $(tail -8 "$T/out.log")"
[ "$(readlink "$HOME/agent-bad/.claude/settings.json")" = ../../dotfiles/agent-bad.json ] && [ "$(cksum < "$HOME/dotfiles/agent-bad.json")" = "$h0" ] && grep -q 'exact original bytes' "$T/out.log" \
  && ok "...and in a folder that fails, the link stays and the linked file has its bytes back" || bad "linked settings.json, failed folder: $(ls -l "$HOME/agent-bad/.claude/settings.json"), out: $(tail -8 "$T/out.log")"

# an update that is rolled back never touched a folder
aworld agent-a; s0="$(snap agent-a)"; aswap --health-file "$T/never-healthy.json" --health-wait 1; rc=$?
[ "$rc" = 22 ] && [ "$(readlink "$AV/current")" = releases/1.2.2-old ] && [ "$(snap agent-a)" = "$s0" ] && ok "an update rolled back for no health report leaves the agent folder as it was" || bad "rolled back: exit $rc, current $(readlink "$AV/current"), $(diff <(echo "$s0") <(snap agent-a) | head -5)"

# which folders: the one the app starts, with no saved setup yet, follows; one with real hooks/ and scripts/ folders, a copy linked to another kit and one that is gone do not
aworld agent-a agent-real agent-other; rm -rf "$AH/last-good"; known 1 "$HOME/agent-real"; known 2 "$HOME/agent-other"; known 3 "$HOME/agent-gone"; mkdir -p "$AH/last-good/broken" "$HOME/Library/Application Support/Talos"
echo '{"v":1,"agent_dir":"~/agent-a"}' > "$HOME/Library/Application Support/Talos/desktop.json"; echo '[]' > "$AH/last-good/broken/meta.json"
rm "$HOME/agent-real/hooks" "$HOME/agent-real/scripts"; mkdir "$HOME/agent-real/hooks" "$HOME/agent-real/scripts"
mkdir -p "$HOME/kit2/hooks" "$HOME/kit2/scripts"; for d in hooks scripts; do rm "$HOME/agent-other/$d"; ln -s "$HOME/kit2/$d" "$HOME/agent-other/$d"; done
r0="$(snap agent-real)"; o0="$(snap agent-other)"; aswap; rc=$?
[ "$rc" = 0 ] && [ "$(ver agent-a)" = 9.9.20-kit ] && [ "$(snap agent-real)" = "$r0" ] && [ "$(snap agent-other)" = "$o0" ] && [ "$(ares)" = '{"v":1,"ok":true,"step":"swap"}' ] \
  && ok "the folder in desktop.json follows; a folder that does not run the shared kit is left alone, without a warning" || bad "which folders: exit $rc, agent-a $(ver agent-a), result $(ares), out: $(tail -8 "$T/out.log")"

# stopped while a folder is being brought along (the app's stop goes to the whole group): that folder is undone, the new app stays, and the result says so
STOPPED='{"v":1,"ok":true,"step":"swap","kit_warning":"not every agent folder was brought up to the new kit release: the update was stopped first"}'
aworld agent-slow; m0="$(cat "$HOME/agent-slow/.talos-version")"; fresh; REL="$N" prepare >/dev/null
python3 - "$T/stop-pid" bash "$APPLY" --swap --checkout "$T/co" --commit "$N" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" --result "$AH/auto-update/result.json" >"$T/out.log" 2>&1 <<'PY'
import os, signal, subprocess, sys, time
p = subprocess.Popen(sys.argv[2:], start_new_session=True)
flag = os.path.join(os.environ["HOME"], "migrating")
for _ in range(600):
    if os.path.exists(flag) or p.poll() is not None: break
    time.sleep(0.1)
os.killpg(p.pid, signal.SIGTERM)
p.wait(60)
PY
[ -e "$HOME/migrating" ] && [ "$(ares)" = "$STOPPED" ] && folders_only && [ "$(cat "$HOME/agent-slow/.talos-version")" = "$m0" ] && [ "$(readlink "$AV/current")" = releases/9.9.20-kit ] && ! grep -q -- '--rollback' "$STUBLOG" \
  && ok "stopped while a folder is brought along: the folder is undone, the update counts with a kit_warning and nothing is rolled back" || bad "stopped mid-folder: result $(ares), marker $(cat "$HOME/agent-slow/.talos-version"), log $(cat "$STUBLOG"), out: $(tail -8 "$T/out.log")"
# stopped after the new app reported healthy and before any folder had its turn: a stand-in `sleep` (the swap's wait for the report) writes the report and stops the swap
aworld agent-a; s0="$(snap agent-a)"; rm -f "$T/came-up.json"
printf '#!/bin/bash\necho ok > "%s"\nkill -TERM "$PPID"\n' "$T/came-up.json" > "$STUB/sleep"; chmod +x "$STUB/sleep"
aswap --health-file "$T/came-up.json" --health-wait 60; rm -f "$STUB/sleep"
[ -s "$T/came-up.json" ] && [ "$(ares)" = "$STOPPED" ] && [ "$(snap agent-a)" = "$s0" ] && [ "$(readlink "$AV/current")" = releases/9.9.20-kit ] && ! grep -q -- '--rollback' "$STUBLOG" \
  && ok "stopped before any folder was brought along: the update counts, and the result says so too" || bad "stopped before the folders: result $(ares), log $(cat "$STUBLOG"), out: $(tail -8 "$T/out.log")"
chmod -R u+w "$HOME" 2>/dev/null; rm -rf "$HOME"; mkdir -p "$HOME"
