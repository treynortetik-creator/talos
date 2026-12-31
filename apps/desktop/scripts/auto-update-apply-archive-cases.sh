#!/usr/bin/env bash
# The archive route's cases of auto-update-apply-test.sh beyond the unpacking itself: changes of its own, the folder that is kept, the
# lock, and the guard (--swap --archive --resume) at each place a power cut can leave things. Not run alone: the test sources it after
# its archive section and shares afresh/aprep/aswap/arestore and ok/bad. The installed release here is B, the next one A.
echo "the archive route: changes of its own, the way back, the guard"
inst() { afresh; aprep "$GOOD" "$GOODSHA" && aswap && rm -rf "$ACO.previous" "$T/previous-folder"; }   # DIR is release B, with its list
nextrel() { aprep "$GOOD" "$GOODSHA" --commit "$A" "$@"; }
nswap() { aswap --commit "$A" "$@"; }
apre() { abash "$APPLY_A" --preflight --archive --checkout "$ACO" --result "$T/result.json" >"$T/out.log" 2>&1; }
at() { sed -n 's/.*"gitSha":"\([0-9a-f]*\)".*/\1/p' "$1/.talos-source.json" 2>/dev/null; }
DIRTY='{"v":1,"ok":false,"step":"swap","why":"dirty"}'

inst; [ -s "$T/code-files/$B" ] && grep -q ' README.md$' "$T/code-files/$B" && ! grep -q 'talos-source' "$T/code-files/$B" \
  && ok "prepare-archive: the release's files are listed with their sha256, outside the folder" || bad "no file list: $(ls "$T/code-files" 2>/dev/null)"
for change in 'echo mine >> "$ACO/README.md"' 'rm "$ACO/README.md"' 'echo new > "$ACO/apps/mine.ts"' 'ln -s /etc/hosts "$ACO/apps/link"' 'echo x > "$ACO/.gitignore"'; do
  inst; nextrel; eval "$change"; apre; rc1=$?; pre="$(res)"; : > "$STUBLOG"; nswap; rc=$?
  [ "$rc1" = 20 ] && [ "$pre" = '{"v":1,"ok":false,"step":"preflight","why":"dirty"}' ] && [ "$rc" = 20 ] && [ "$(res)" = "$DIRTY" ] && [ "$(at "$ACO")" = "$B" ] && [ ! -e "$ACO.previous" ] && [ ! -s "$STUBLOG" ] \
    && ok "changes of its own ($change): refused as dirty at the check and at the swap, nothing moved" || bad "dirty ($change): pre $rc1 $pre, swap $rc $(res)"
done
inst; nextrel; mkdir -p "$ACO/node_modules/p" "$ACO/apps/web/dist" "$ACO/kit/__pycache__" "$ACO/plugins/m/.claude-plugin/types"
echo 1 > "$ACO/node_modules/p/i.js"; echo page > "$ACO/apps/web/dist/index.html"; echo c > "$ACO/kit/__pycache__/a.pyc"; echo '*' > "$ACO/plugins/m/.claude-plugin/types/.gitignore"
echo MINE=1 > "$ACO/.env"; : > "$ACO/.DS_Store"; apre; rc1=$?; nswap; rc=$?
[ "$rc1" = 0 ] && [ "$rc" = 0 ] && [ "$(cat "$ACO/.env")" = MINE=1 ] && [ "$(cat "$ACO/apps/web/dist/index.html")" = page ] && [ ! -e "$ACO/node_modules/p" ] && [ ! -e "$ACO/kit/__pycache__" ] \
  && ok "what builds, installs and macOS write is no change; .env and a built page are carried into the new release" || bad "generated files: pre $rc1, swap $rc, $(res), $(cat "$T/out.log")"

# the next release built before anybody waits for it: a second prepare that names its tree keeps it only while nothing in it changed
inst; nextrel; early="$TREE"; : > "$STUBLOG"; nextrel --tree-sha256 "$early" --list-sha256 "$LIST"; rc=$?
[ "$rc" = 0 ] && [ "$(res)" = "{\"v\":1,\"ok\":true,\"step\":\"prepare-archive\",\"tree_sha256\":\"$early\",\"list_sha256\":\"$LIST\",\"reused\":true}" ] && ! grep -q pnpm "$STUBLOG" && [ "$(at "$ACO.next")" = "$A" ] \
  && ok "prepare-archive --tree-sha256: the tree built before is used, nothing is installed again" || bad "reuse: exit $rc, $(res), $(cat "$STUBLOG")"
for change in 'echo x >> "$ACO.next/README.md"' 'echo x > "$ACO.next/node_modules.js"' 'rm -rf "$ACO.next"' 'rm "$T/code-files/$A"' 'sed -i.b 1d "$T/code-files/$A"' 'mkdir -p "$ACO/apps/relay/dist"; : > "$ACO/apps/relay/dist/index.js"'; do
  inst; nextrel; early="$TREE"; eval "$change"; : > "$STUBLOG"; nextrel --tree-sha256 "$early" --list-sha256 "$LIST"; rc=$?
  [ "$rc" = 0 ] && ! grep -q reused "$T/result.json" && grep -q pnpm "$STUBLOG" && [ ! -e "$ACO.next/node_modules.js" ] && ! grep -qx x "$ACO.next/README.md" && [ -s "$T/code-files/$A" ] \
    && ok "prepared before, then ($change): built again from the tarball" || bad "stale tree ($change): exit $rc, $(res)"
done
inst; aprep "$GOOD" "$GOODSHA"; early="$TREE"; nextrel --tree-sha256 "$early" --list-sha256 "$LIST"; rc=$?
[ "$rc" = 0 ] && ! grep -q reused "$T/result.json" && [ "$(at "$ACO.next")" = "$A" ] && ok "a tree built for another release is not used" || bad "tree of another release: exit $rc, $(res)"

# the folder before: gone only after the healthy report, and only when it is the updater's own and had a list
inst; nextrel; : > "$STUBLOG"; export HEALTH_OUT="$T/healthy-9.9.9.json"; HEALTH_AFTER=1 nswap --health-file "$HEALTH_OUT" --health-wait 5; rc=$?
[ "$rc" = 0 ] && [ "$(at "$ACO")" = "$A" ] && [ ! -e "$ACO.previous" ] && [ -z "$(ls -d "$ACO".trash.* "$ACO".before-update-* 2>/dev/null)" ] && [ ! -e "$T/previous-folder" ] \
  && ok "healthy: the folder before is cleaned up" || bad "cleanup: exit $rc, $(res), $(ls -d "$ACO"*)"
inst; nextrel; rm "$T/code-files/$B"; echo mine > "$ACO/apps/mine.ts"; HEALTH_AFTER=1 nswap --health-file "$HEALTH_OUT" --health-wait 5; rc=$?
[ "$rc" = 0 ] && [ "$(at "$ACO")" = "$A" ] && [ "$(cat "$ACO".before-update-*/apps/mine.ts 2>/dev/null)" = mine ] \
  && ok "no list for the installed folder: it updates, and the old folder is kept, never deleted" || bad "no list: exit $rc, $(res), $(ls -d "$ACO"*)"
inst; nextrel; mkdir "$ACO.previous"; echo theirs > "$ACO.previous/T"; nswap; rc=$?
[ "$rc" = 0 ] && [ "$(cat "$ACO".kept-*/T 2>/dev/null)" = theirs ] && [ "$(at "$ACO.previous")" = "$B" ] \
  && ok "a .previous the updater did not put there is set aside, not deleted" || bad "foreign previous: exit $rc, $(ls -d "$ACO"*)"
inst; mkdir "$ACO.previous"; arestore; rc=$?
[ "$rc" = 20 ] && [ "$(at "$ACO")" = "$B" ] && ok "restore --archive never puts back a .previous that is not the updater's own" || bad "foreign restore: exit $rc, $(res)"
# a first setup without git leaves only .talos-commit: the way back takes such a folder
inst; rm "$ACO/.talos-source.json"; echo "$B" > "$ACO/.talos-commit"; nextrel; nswap; rc1=$?; arestore; rc=$?
[ "$rc1" = 0 ] && [ "$rc" = 0 ] && [ "$(cat "$ACO/.talos-commit")" = "$B" ] && [ ! -e "$ACO.previous" ] \
  && ok "the way back takes a folder marked only with .talos-commit" || bad "talos-commit restore: swap $rc1, restore $rc, $(res)"
inst; mkdir "$ACO/.git"; aprep "$GOOD" "$GOODSHA" --commit "$A"; rc=$?
[ "$rc" = 20 ] && [ "$(res)" = '{"v":1,"ok":false,"step":"prepare-archive","why":"checkout"}' ] && [ ! -e "$ACO.next" ] \
  && ok "a git checkout never takes the archive route (refused at prepare)" || bad "git checkout: exit $rc, $(res)"
inst; bash -c 'sleep 30; :' auto-update-apply.sh --env-cleaned --swap & holder=$!; echo "$holder" > "$T/apply.lock"; nextrel; rc=$?; held="$(res)"; kill "$holder"; wait "$holder" 2>/dev/null; nextrel; rc2=$?
[ "$rc" = 20 ] && [ "$held" = '{"v":1,"ok":false,"step":"prepare-archive","why":"stopped"}' ] && [ "$rc2" = 0 ] \
  && ok "a second run beside a live one is refused; a dead holder's lock is taken over" || bad "lock: $rc $held, then $rc2"
mkdir -p "$T/df"; printf '#!/bin/bash\necho "Filesystem 1024-blocks Used Available"; echo "d 100 99 1"\n' > "$T/df/df"; chmod +x "$T/df/df"
sed "s|^TOOL_DIRS=\"|TOOL_DIRS=\"$(nospace "$T/df") |" "$APPLY_A" > "$T/apply-full.sh"
inst; : > "$STUBLOG"; PNPM_FAIL_AT=1 APREP_SCRIPT="$T/apply-full.sh" nextrel; rc=$?
[ "$rc" = 20 ] && [ "$(res)" = '{"v":1,"ok":false,"step":"prepare-archive","why":"no_space"}' ] && [ ! -e "$ACO.next" ] && [ "$(at "$ACO")" = "$B" ] \
  && ok "a full disk while the next release is built: said as no_space, the folder untouched" || bad "full disk: exit $rc, $(res)"

# the note of which folder was set aside is whole and forced to disk before the first rename; a broken one never deletes anything
ino() { stat -c %i "$1" 2>/dev/null || stat -f %i "$1"; }
printf '#!/bin/bash\necho "sync rec=$(cat "%s" 2>/dev/null) prev=$([ -e "%s" ] && echo 1 || echo 0)" >> "%s"\n' "$T/previous-folder" "$ACO.previous" "$T/sync.log" > "$STUBA/sync"; chmod +x "$STUBA/sync"
inst; nextrel; rm -f "$T/sync.log"; old="$(ino "$ACO")"; nswap; rc=$?
[ "$rc" = 0 ] && [ "$(head -n 1 "$T/sync.log" 2>/dev/null)" = "sync rec= prev=0" ] && grep -qx "sync rec=$old drop prev=0" "$T/sync.log" && [ ! -e "$T/previous-folder.tmp" ] \
  && ok "the record is forced out before it takes its name, and again before the folder moves" || bad "record sync: exit $rc, $(cat "$T/sync.log" 2>&1)"
rm -f "$STUBA/sync"
inst; nextrel; rm -f "$MVCOUNT"; MV_FAIL_AT=1 nswap; rc=$?
[ "$rc" != 0 ] && [ "$(at "$ACO")" = "$B" ] && [ ! -e "$ACO.previous" ] && ok "a record that can't take its name: nothing moves" || bad "record rename: exit $rc, $(ls -d "$ACO"*)"
for junk in '' 'junk'; do
  inst; nextrel; nswap; printf '%s' "$junk" > "$T/previous-folder"; arestore; rc=$?
  [ "$rc" = 20 ] && [ "$(at "$ACO")" = "$A" ] && [ "$(at "$ACO.previous")" = "$B" ] && grep -q 'empty or unreadable' "$T/out.log" \
    && ok "record '$junk' with a folder in place: nothing is moved or deleted, and it says what it found" || bad "broken record '$junk': exit $rc, $(ls -d "$ACO"*), $(cat "$T/out.log")"
  abash "$APPLY_A" --cleanup --archive --checkout "$ACO" --result "$T/result.json" >"$T/out.log" 2>&1
  [ "$(at "$ACO.previous")" = "$B" ] && grep -q 'empty or unreadable' "$T/out.log" && ok "record '$junk': cleanup deletes nothing and says so" || bad "cleanup with '$junk': $(ls -d "$ACO"*), $(cat "$T/out.log")"
  mv "$ACO" "$T/aside.$$"; arestore; rc=$?; rm -rf "$T/aside.$$"
  [ "$rc" = 0 ] && [ "$(at "$ACO")" = "$B" ] && ok "record '$junk' and no folder at all: the release set aside is renamed back" || bad "no folder, record '$junk': exit $rc, $(cat "$T/out.log")"
done

# folders a cut can leave on the way: removed only when the updater recorded them, and never with something of a person's in it
tidy() { abash "$APPLY_A" --cleanup --archive --checkout "$ACO" --result "$T/result.json" >"$T/out.log" 2>&1; }
inst; cp -R "$ACO" "$ACO.discard.111"; cp -R "$ACO" "$ACO.failed.222"; cp -R "$ACO" "$ACO.trash.333"; tidy
[ -d "$ACO.discard.111" ] && [ -d "$ACO.failed.222" ] && [ -d "$ACO.trash.333" ] && ok "a folder the updater never recorded is not removed, whatever its name" || bad "by name: $(ls -d "$ACO"*)"
for d in discard.111 failed.222 trash.333; do echo "$(ino "$ACO.$d") check" >> "$T/made-folders"; done
echo mine > "$ACO.discard.111/apps/mine.ts"; echo MINE=2 > "$ACO.failed.222/.env"; tidy
[ -e "$ACO.discard.111/apps/mine.ts" ] && [ -e "$ACO.failed.222/.env" ] && [ ! -e "$ACO.trash.333" ] \
  && ok "a recorded folder goes unless a file or a setting in it is a person's own" || bad "own changes: $(ls -d "$ACO"*), $(cat "$T/out.log")"
inst; nextrel; nswap; echo mine >> "$ACO/README.md"; arestore; rc=$?; kept="$(tail -1 "$ACO".discard.*/README.md 2>/dev/null)"
[ "$rc" = 0 ] && [ "$(at "$ACO")" = "$B" ] && [ "$kept" = mine ] && grep -q 'something in it is not from the release' "$T/out.log" \
  && ok "the way back keeps the newer folder when somebody changed a file in it, and says so" || bad "edit in the newer folder: exit $rc, kept '$kept', $(ls -d "$ACO"*), $(cat "$T/out.log")"
printf '#!/bin/bash\ncase "$*" in *.discard.*|*.failed.*) exit 1 ;; esac\nexec /bin/rm "$@"\n' > "$STUBA/rm"; chmod +x "$STUBA/rm"
inst; nextrel; nswap; arestore; rc=$?; left="$(ls -d "$ACO".discard.* 2>/dev/null)"
rm -f "$STUBA/rm"; tidy
[ "$rc" = 0 ] && [ -n "$left" ] && [ ! -e "$left" ] && ok "the way back cut while removing the newer folder: recorded, and gone at the next cleanup" || bad "discard leftover: exit $rc, left '$left', $(ls -d "$ACO"*), $(cat "$T/out.log")"
printf '#!/bin/bash\ncase "$*" in *.failed.*) exit 1 ;; esac\nexec /bin/rm "$@"\n' > "$STUBA/rm"; chmod +x "$STUBA/rm"
inst; nextrel; INSTALL_RC=1 nswap; left="$(ls -d "$ACO".failed.* 2>/dev/null)"; rm -f "$STUBA/rm"; tidy
[ -n "$left" ] && [ ! -e "$left" ] && ok "a failed swap cut while removing the new folder: recorded, and gone at the next cleanup" || bad "failed leftover: left '$left', $(ls -d "$ACO"*), $(cat "$T/out.log")"

# ---- the guard: each place a cut can leave things ----
GAPPLY="$T/apply-a-resume.sh"; sed 's/^RESUME_PAUSE=20$/RESUME_PAUSE=0/' "$APPLY_A" > "$GAPPLY"; grep -qx 'RESUME_PAUSE=0' "$GAPPLY" || bad "RESUME_PAUSE was not rewritten"
GDEST="$T/GuardApps"; GPLIST="$GDEST/Talos.app/Contents/Info.plist"
cut() {  # cut <prepared|one|both> <version of the app in place>
  inst; nextrel; rm -rf "$GDEST" "$T/result.json" "$HEALTH_OUT"; mkdir -p "$GDEST/Talos.app/Contents"
  /usr/libexec/PlistBuddy -c "Add :CFBundleShortVersionString string $2" "$GPLIST" >/dev/null 2>&1
  [ "$1" = prepared ] || { printf '%s drop\n' "$(ino "$ACO")" > "$T/previous-folder"; mv "$ACO" "$ACO.previous"; }
  [ "$1" != both ] || mv "$ACO.next" "$ACO"
  echo '{}' > "$T/pending.json"; echo x > "$T/swap-guard.sh"; : > "$STUBLOG"
}
guard() {
  abash "$GAPPLY" --swap --archive --checkout "$ACO" --commit "$A" --version 9.9.9 --tree-sha256 "$TREE" --zip "$T/gone.zip" --sha256 "$PIN" --team ABCDE12345 \
    --dest "$GDEST" --result "$T/result.json" --health-file "$HEALTH_OUT" --health-wait 2 --resume >"$T/out.log" 2>&1
}
whole() { [ "$(at "$ACO")" = "$1" ] && [ -f "$ACO/apps/desktop/scripts/install.sh" ]; }
for where in prepared one both; do
  cut "$where" 9.9.8; guard; rc=$?
  [ "$rc" = 0 ] && whole "$B" && [ ! -e "$ACO.previous" ] && ! grep -q '^install' "$STUBLOG" \
    && ok "guard, cut $where with the old app: the old folder is whole again" || bad "guard $where old: exit $rc, $(ls -d "$ACO"*), $(cat "$T/out.log")"
done
cut one 9.9.8; echo '{"v":1,"ok":false,"step":"swap","why":"checkout","restored":false}' > "$T/result.json"; guard
whole "$B" && ok "guard: no folder at all is mended even when a result was already written" || bad "guard settled, missing folder: $(ls -d "$ACO"*)"
for where in one both; do
  cut "$where" 9.9.9; : > "$STUBLOG"; guard; rc=$?
  [ "$rc" = 22 ] && whole "$B" && grep -q "^install T --rollback --dest $GDEST --no-open$" "$STUBLOG" && [ "$(res)" = '{"v":1,"ok":false,"step":"swap","why":"unhealthy","restored":true}' ] && [ ! -e "$T/swap-guard.sh" ] \
    && ok "guard, cut $where with the new app and no healthy report: the app and the folder both go back" || bad "guard $where new unhealthy: exit $rc, $(res), $(ls -d "$ACO"*), $(cat "$T/out.log")"
done
cut one 9.9.9; ( sleep 1; echo '{"v":1}' > "$HEALTH_OUT" ) & guard; rc=$?; wait
[ "$rc" = 0 ] && whole "$A" && [ ! -e "$ACO.previous" ] && [ "$(res)" = '{"v":1,"ok":true,"step":"swap"}' ] \
  && ok "guard, new app healthy: the new folder stays and the one before is cleaned up" || bad "guard healthy: exit $rc, $(res), $(ls -d "$ACO"*), $(cat "$T/out.log")"
cut one 9.9.9; ROLLBACK_RC=7 guard; rc=$?
[ "$rc" = 22 ] && whole "$A" && [ "$(at "$ACO.previous")" = "$B" ] && [ "$(cat "$T/swap-guard.tries")" = 1 ] && [ -e "$T/swap-guard.sh" ] \
  && ok "guard: an app that can't go back keeps its folder, the old one and the guard for the next try" || bad "guard rollback fails: exit $rc, $(ls -d "$ACO"*), $(cat "$T/out.log")"
cut one 9.9.8; bash -c 'sleep 30; :' auto-update-apply.sh --env-cleaned --swap --result "$T/result.json" & busy=$!; sleep 1; guard; rc=$?; kill "$busy"; wait "$busy" 2>/dev/null
[ "$rc" = 0 ] && [ ! -e "$ACO" ] && [ -e "$T/swap-guard.sh" ] && ok "guard: an archive swap that still runs is left alone" || bad "guard beside a running swap: exit $rc, $(ls -d "$ACO"*)"
rm -f "$T/pending.json" "$T/swap-guard.sh" "$T/swap-guard.tries" "$HEALTH_OUT"
