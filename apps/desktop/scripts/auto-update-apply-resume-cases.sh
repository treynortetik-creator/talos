#!/usr/bin/env bash
# The --resume cases of auto-update-apply-test.sh (the guard, AutoUpdaterGuard.swift). Not run alone: the test sources it after the
# health gate, so it shares that file's stubs, trees, fresh/prepare and ok/bad. Each case starts as a power cut left things: the checkout on
# the release, pending.json there, no result.
echo "the guard (--swap --resume)"
RAPPLY="$T/apply-resume.sh"; sed 's/^RESUME_PAUSE=20$/RESUME_PAUSE=0/' "$APPLY" > "$RAPPLY"
grep -qx 'RESUME_PAUSE=0' "$RAPPLY" || bad "the RESUME_PAUSE line of the script was not rewritten"
RDEST="$T/ResumeApps"; RPLIST="$RDEST/Talos.app/Contents/Info.plist"
cut_short() {  # cut_short <version of the app in place>
  fresh; prepare; rm -rf "$RDEST" "$T/result.json" "$HEALTH_OUT"; mkdir -p "$RDEST/Talos.app/Contents"
  /usr/libexec/PlistBuddy -c "Add :CFBundleShortVersionString string $1" "$RPLIST" >/dev/null 2>&1
  echo '{}' > "$T/pending.json"; echo x > "$T/swap-guard.sh"; : > "$STUBLOG"
}
resume() {
  /bin/bash "$RAPPLY" --swap --checkout "$T/co" --commit "$B" --to main --zip "$T/gone.zip" --sha256 "$PIN" --team ABCDE12345 --dest "$RDEST" \
    --result "$T/result.json" --health-file "$HEALTH_OUT" --health-wait 2 --version 9.9.9 --resume >"$T/out.log" 2>&1
}
cut_short 9.9.9; STUB_PLIST="$RPLIST" ROLLBACK_UNDO=1 resume; rc=$?
if [ "$rc" = 22 ] && head_is "$A" && on_main && [ "$(res)" = '{"v":1,"ok":false,"step":"swap","why":"unhealthy","restored":true}' ] \
  && [ "$(grep -c "^install B --rollback --dest $RDEST --no-open$" "$STUBLOG")" = 1 ] && [ "$(grep -c "^open $RDEST/Talos.app$" "$STUBLOG")" = 2 ] \
  && ! grep -q -- '--from-release' "$STUBLOG" && [ ! -e "$T/swap-guard.sh" ]; then
  ok "the new app never reports: it was opened, then the previous app and the checkout are back, and the guard is done"
else bad "resume, unhealthy: exit $rc, result $(res), log: $(cat "$STUBLOG"), out: $(cat "$T/out.log")"; fi
cut_short 9.9.9; ROLLBACK_RC=7 resume; rc=$?; first="$rc $(cat "$T/swap-guard.tries" 2>/dev/null) $([ -e "$T/swap-guard.sh" ] && echo armed) $(res)"
echo 11 > "$T/swap-guard.tries"; ROLLBACK_RC=7 resume; rc=$?
if [ "$first" = "22 1 armed " ] && [ "$rc" = 22 ] && [ "$(res)" = '{"v":1,"ok":false,"step":"swap","why":"rollback_failed","restored":false}' ] \
  && [ ! -e "$T/swap-guard.sh" ] && [ ! -e "$T/swap-guard.tries" ]; then
  ok "the previous app can't be put back: the guard stays for the next try, and the last try says so and ends it"
else bad "resume, rollback fails: first '$first', last $rc, result $(res), out: $(cat "$T/out.log")"; fi
# giving up: the copy that is signed and knows the mode is run once for the owner's line (a stand-in codesign; the app in place has no key)
mkdir -p "$T/gu"; printf '#!/bin/bash\nexit 0\n' > "$T/gu/codesign"; chmod +x "$T/gu/codesign"
sed "s|^TOOL_DIRS=\"|TOOL_DIRS=\"$(nospace "$T/gu") |" "$RAPPLY" > "$T/apply-gaveup.sh"
cut_short 9.9.9; OLD="$RDEST/.Talos.app.previous/Contents"; mkdir -p "$OLD/MacOS"; rm -f "$HOME/said"
/usr/libexec/PlistBuddy -c "Add :TalosUpdateGaveUpLine bool true" "$OLD/Info.plist" >/dev/null 2>&1
printf '#!/bin/bash\necho "$*" >> "$HOME/said"\n' > "$OLD/MacOS/Talos"; chmod +x "$OLD/MacOS/Talos"
echo 11 > "$T/swap-guard.tries"; RAPPLY="$T/apply-gaveup.sh" ROLLBACK_RC=7 resume; rc=$?
if [ "$rc" = 22 ] && [ "$(cat "$HOME/said" 2>/dev/null)" = --update-gave-up ] && [ -f "$T/gave-up" ]; then ok "giving up: the signed copy is run for the owner's one line"
else bad "resume, gave up: exit $rc, said '$(cat "$HOME/said" 2>/dev/null)', out: $(cat "$T/out.log")"; fi
cut_short 9.9.9; ( sleep 1; rm "$T/pending.json" ) & resume; rc=$?; wait   # healthy: the app settles the update itself, at once
if [ "$rc" = 0 ] && head_is "$B" && [ -z "$(res)" ] && ! grep -q '^install' "$STUBLOG" && grep -q '^kit-ensure ensure' "$STUBLOG"; then
  ok "the new app came up and settled the update: kept, and the kit still follows"
else bad "resume, healthy: exit $rc, result $(res), log: $(cat "$STUBLOG")"; fi
cut_short 9.9.8; mv "$RDEST/Talos.app" "$RDEST/.Talos.app.old"; resume; rc=$?
if [ "$rc" = 0 ] && [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$RPLIST")" = 9.9.8 ] && [ -z "$(res)" ] \
  && grep -q "^open $RDEST/Talos.app$" "$STUBLOG" && ! grep -q '^install' "$STUBLOG"; then
  ok "cut between the two renames: the copy that was set aside is Talos.app again and is opened (it puts the checkout back itself)"
else bad "resume, no app in place: exit $rc, result $(res), ls: $(ls -A "$RDEST"), log: $(cat "$STUBLOG")"; fi
cut_short 9.9.9; : > "$RPLIST"; mkdir -p "$RDEST/.Talos.app.previous/Contents"
/usr/libexec/PlistBuddy -c "Add :CFBundleShortVersionString string 9.9.8" "$RDEST/.Talos.app.previous/Contents/Info.plist" >/dev/null 2>&1; resume; rc=$?
if [ "$rc" = 0 ] && [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$RPLIST")" = 9.9.8 ] && [ -d "$RDEST/.Talos.app.damaged" ]; then
  ok "a new app that was cut while it was written: the previous one takes its place"
else bad "resume, damaged app: exit $rc, ls: $(ls -A "$RDEST"), out: $(cat "$T/out.log")"; fi
cut_short 9.9.8; echo releases/old > "$T/kit-before-swap"   # the old app opened by itself, and puts things back with --restore
STUB_VENDOR="$T/vendor" /bin/bash "$APPLY" --restore --checkout "$T/co" --commit "$B" --to main --result "$T/restore.json" >"$T/out.log" 2>&1; rc=$?
if [ "$rc" = 0 ] && head_is "$A" && grep -q "^kit-ensure relink --vendor $T/vendor --target releases/old$" "$STUBLOG" && [ ! -e "$T/kit-before-swap" ]; then
  ok "cut before the new app was in place: --restore puts the kit back too"
else bad "restore with a moved kit: exit $rc, log: $(cat "$STUBLOG"), out: $(cat "$T/out.log")"; fi
cut_short 9.9.8; rm "$T/pending.json"; resume; rc=$?
if [ "$rc" = 0 ] && head_is "$B" && [ -z "$(res)" ] && [ ! -s "$STUBLOG" ]; then ok "an update the app has settled is left alone"
else bad "resume, settled: exit $rc, result $(res), log: $(cat "$STUBLOG")"; fi
cut_short 9.9.9; /bin/bash -c 'sleep 30; :' auto-update-apply.sh --swap --result "$T/result.json" --version 9.9.9 & busy=$!; sleep 1; resume; rc=$?
kill "$busy"; wait "$busy" 2>/dev/null
if [ "$rc" = 0 ] && [ ! -s "$STUBLOG" ] && [ -e "$T/swap-guard.sh" ] && [ ! -e "$T/swap-guard.pid" ]; then ok "a swap that still runs is left alone, and the guard stays ready"
else bad "resume, swap runs: exit $rc, log: $(cat "$STUBLOG"), out: $(cat "$T/out.log")"; fi
rm -f "$T/pending.json" "$T/swap-guard.sh" "$HEALTH_OUT"
