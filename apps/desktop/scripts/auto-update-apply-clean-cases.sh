#!/usr/bin/env bash
# The clean-check cases of auto-update-apply-test.sh (#1322: what Talos builds and the repo ignores is not a change; tracked edits, stray
# files, .git/info/exclude and a planted .gitignore still are). Not run alone: the test sources it after the other clean cases, so it
# shares that file's trees (A, B), fresh/pre/prepare, res, head_is, pre_refused and ok/bad.
# what Talos builds in its own clone (the local relay's apps/web/dist and apps/relay/dist, kit bytecode) and config the repo ignores on
# purpose are not changes of its own (#1322); a tracked edit, a stray file and a file hidden by .git/info/exclude still are, named
made() { mkdir -p "$T/co/apps/web/dist/assets" "$T/co/apps/relay/dist" "$T/co/kit/scripts/__pycache__"; echo a > "$T/co/apps/web/dist/assets/a.js"
  echo r > "$T/co/apps/relay/dist/index.js"; echo b > "$T/co/kit/scripts/__pycache__/x.pyc"; echo k=v > "$T/co/.env.railway"; }
fresh; made; pre; rc=$?
[ "$rc" = 0 ] && [ "$(res)" = '{"v":1,"ok":true,"step":"preflight"}' ] && ok "preflight: built dist folders, __pycache__ and a repo-ignored .env file are not changes" || bad "preflight built outputs: exit $rc, result $(res), $(cat "$T/out.log")"
fresh; made; prepare; rc=$?
[ "$rc" = 0 ] && head_is "$B" && [ -f "$T/co/apps/web/dist/assets/a.js" ] && ok "prepare: a clone with its built outputs moves to the release and keeps them" || bad "prepare built outputs: exit $rc, result $(res), $(cat "$T/out.log")"
fresh; made; echo edited >> "$T/co/package.json"; pre; pre_refused "a tracked edit beside built outputs" dirty
grep -q 'package.json' "$T/out.log" && ! grep -q 'dist' "$T/out.log" && ok "preflight: the refusal names the edited file, not the built outputs" || bad "refusal text: $(cat "$T/out.log")"
fresh; made; echo stray > "$T/co/stray.txt"; prepare; rc=$?
[ "$rc" = 20 ] && [ "$(res)" = '{"v":1,"ok":false,"step":"prepare","why":"dirty"}' ] && grep -q 'stray.txt' "$T/out.log" && ok "prepare: a stray file beside built outputs is refused and named" || bad "stray beside outputs: exit $rc, result $(res), $(cat "$T/out.log")"
fresh; echo 'dist/' >> "$T/co/.git/info/exclude"; mkdir -p "$T/co/apps/bridge/src/dist"; echo x > "$T/co/apps/bridge/src/dist/evil.sh"; echo 'evil()' > "$T/co/apps/x.sh"; echo 'apps/x.sh' >> "$T/co/.git/info/exclude"; pre; pre_refused "a file hidden only by .git/info/exclude" dirty
# a planted .gitignore that hides itself and what is beside it: plain, upper-case (the Mac's disk reads it as .gitignore) and in a folder
# whose name git quotes
for gi in apps/desktop/scripts/.gitignore apps/desktop/scripts/.GITIGNORE "apps/caf$(printf '\303\251')/.gitignore" 'apps/q"d/.gitignore'; do
  fresh; mkdir -p "$T/co/$(dirname "$gi")"; echo '*' > "$T/co/$gi"; echo 'evil()' > "$T/co/$(dirname "$gi")/evil.sh"; pre; rc=$?
  [ "$rc" = 20 ] && [ "$(res)" = '{"v":1,"ok":false,"step":"preflight","why":"dirty"}' ] && ok "preflight: a planted self-hiding $gi is refused" || bad "planted $gi: exit $rc, result $(res), $(cat "$T/out.log")"
done
fresh; echo 'evil.sh' >> "$T/co/.git/info/exclude"; echo x > "$T/co/evil.sh"; prepare; rc=$?
[ "$rc" = 20 ] && [ "$(res)" = '{"v":1,"ok":false,"step":"prepare","why":"dirty"}' ] && ok "a file hidden by .git/info/exclude is seen by the clean check" || bad "hidden by exclude: exit $rc, result $(res)"
# Claude Code's generated plugin types (a types folder with its own .gitignore of *, written inside the kit after one CLI start): the repo
# ignores the folder, so neither it nor that nested .gitignore is a change. The same file under a folder the repo does not ignore still is.
ty=plugins/talos-app-mod/.claude-plugin/types
fresh; mkdir -p "$T/co/$ty"; echo 'export {}' > "$T/co/$ty/x.d.ts"; echo '*' > "$T/co/$ty/.gitignore"; pre; rc=$?
[ "$rc" = 0 ] && [ "$(res)" = '{"v":1,"ok":true,"step":"preflight"}' ] && ok "preflight: Claude Code's generated plugin types folder is not a change" || bad "plugin types: exit $rc, result $(res), $(cat "$T/out.log")"
fresh; mkdir -p "$T/co/$ty/sub"; echo '*' > "$T/co/$ty/sub/.gitignore"; pre; pre_refused "a .gitignore below the ignored types folder" dirty
fresh; mkdir -p "$T/co/plugins/talos-app-mod/types"; echo '*' > "$T/co/plugins/talos-app-mod/types/.gitignore"; pre; pre_refused "a self-hiding .gitignore in a similar folder" dirty
# The 0.1.23 -> 0.1.24 shape: the root .gitignore does not name the folder, only the plugin's own tracked .gitignore does.
only_plugin() { git -C "$T/co" rm -q --cached .gitignore 2>/dev/null; printf 'node_modules/\ndist/\n__pycache__/\n.env.*\n' > "$T/co/.gitignore"
  printf '.claude-plugin/types/\n' > "$T/co/plugins/talos-app-mod/.gitignore"; git -C "$T/co" add .gitignore plugins/talos-app-mod/.gitignore
  git -C "$T/co" -c user.email=t@t -c user.name=t commit -qm plugin-ignore; }
fresh; mkdir -p "$T/co/plugins/talos-app-mod"; only_plugin; mkdir -p "$T/co/$ty"; echo 'export {}' > "$T/co/$ty/x.d.ts"; echo '*' > "$T/co/$ty/.gitignore"; pre; rc=$?
[ "$rc" = 0 ] && [ "$(res)" = '{"v":1,"ok":true,"step":"preflight"}' ] && ok "preflight: the types folder is not a change when only the plugin's own .gitignore names it" || bad "plugin-only ignore: exit $rc, result $(res), $(cat "$T/out.log")"
# no tracked .gitignore names the folder: its .gitignore is refused
fresh; mkdir -p "$T/co/plugins/talos-app-mod"; only_plugin; : > "$T/co/plugins/talos-app-mod/.gitignore"; git -C "$T/co" -c user.email=t@t -c user.name=t commit -qam unname
mkdir -p "$T/co/$ty"; echo '*' > "$T/co/$ty/.gitignore"; pre; rc=$?
[ "$rc" = 20 ] && [ "$(res)" = '{"v":1,"ok":false,"step":"preflight","why":"dirty"}' ] && ok "preflight: a types/.gitignore that no tracked .gitignore names is refused" || bad "unnamed types folder: exit $rc, result $(res), $(cat "$T/out.log")"
