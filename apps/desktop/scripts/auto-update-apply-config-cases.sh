#!/usr/bin/env bash
# The config cases of auto-update-apply-test.sh: config keys, control files and a .git that is not a folder, which steer git too. Not run alone: the test sources it,
# so it shares that file's stubs, trees (A, B), fresh/prepare/swap and ok/bad.
# ---- the checkout's own files steer git too: config keys, control files, a .git that is not a folder ----
cfgwhy='{"v":1,"ok":false,"step":"prepare","why":"checkout-config"}'
refused() {  # refused <what>: prepare was refused as checkout-config, nothing moved or installed
  local rc=$?
  if [ "$rc" = 20 ] && head_is "$A" && [ "$(res)" = "$cfgwhy" ] && ! grep -q '^pnpm\|^install' "$STUBLOG"; then ok "$1: refused (checkout-config), nothing moved"
  else bad "$1: exit $rc, head $(git -C "$T/co" rev-parse --short HEAD), result $(res)"; fi
}
fresh; mv "$T/co/.git" "$T/gd"; echo "gitdir: $T/gd" > "$T/co/.git"; prepare; refused "a .git that is a gitdir file"
fresh; mv "$T/co/.git" "$T/gd"; ln -s "$T/gd" "$T/co/.git"; prepare; refused "a .git that is a symlink"
for key in core.sshCommand core.pager filter.x.smudge include.path core.attributesFile alias.status uploadpack.packObjectsHook diff.external; do
  fresh; git -C "$T/co" config "$key" "$T/no-such-include"; prepare; refused "config key $key"
done
fresh; git -C "$T/co" config core.hooksPath .githooks; prepare; rc=$?
[ "$rc" = 0 ] && head_is "$B" && ok "core.hooksPath=.githooks (what the checkout's own install-hooks.sh sets) is not refused" || bad "githooks: exit $rc, result $(res)"
fresh; git -C "$T/co" config user.name someone; git -C "$T/co" config branch.main.rebase false; prepare; rc=$?
[ "$rc" = 0 ] && head_is "$B" && ok "the keys a clone and a developer have (branch.*, user.name) are not refused" || bad "plain keys: exit $rc, result $(res)"
for what in info/attributes info/grafts shallow objects/info/alternates config.worktree; do
  fresh; mkdir -p "$(dirname "$T/co/.git/$what")"; : > "$T/co/.git/$what"; prepare; refused "control file .git/$what"
done
fresh; git -C "$T/co" replace --force "$A" "$B" 2>/dev/null; prepare; refused "a refs/replace entry"
fresh; printf '%s refs/replace/%s\n' "$B" "$A" >> "$T/co/.git/packed-refs"; prepare; refused "a packed refs/replace entry"
# ancestry forged by a graft or a replace: a local commit made to look like an ancestor of the release
forge() {  # forge graft|replace: L (a local commit on A) becomes B's parent in the checkout's own view
  git -C "$T/co" checkout -q -b side; echo mine > "$T/co/mine.txt"; git -C "$T/co" add mine.txt; git -C "$T/co" commit -qm mine; L="$(git -C "$T/co" rev-parse HEAD)"
  git -C "$T/co" checkout -q main; git -C "$T/co" update-ref refs/heads/main "$L"; git -C "$T/co" checkout -q main
  if [ "$1" = graft ]; then echo "$B $L" > "$T/co/.git/info/grafts"; else git -C "$T/co" replace --graft "$B" "$L" 2>/dev/null; fi
}
for how in graft replace; do
  fresh; forge "$how"; prepare; rc=$?
  if [ "$rc" = 20 ] && head_is "$L" && ! grep -q '^pnpm\|^install' "$STUBLOG"; then ok "prepare: a local commit made to look like an ancestor by a $how is refused, nothing moved"
  else bad "forged ancestry ($how): exit $rc, head $(git -C "$T/co" rev-parse --short HEAD), result $(res)"; fi
  fresh; forge "$how"; git -C "$T/co" checkout -q --detach "$B" 2>/dev/null
  bash "$APPLY" --restore --checkout "$T/co" --to "$L" --commit "$B" --result "$T/r.json" >/dev/null 2>&1; rc=$?
  [ "$rc" = 20 ] && ! head_is "$L" && ok "restore --to: a forged ancestry ($how) is refused" || bad "restore with a forged ancestry ($how): exit $rc, head $(git -C "$T/co" rev-parse --short HEAD)"
  fresh; prepare >/dev/null; : > "$STUBLOG"; forge "$how" 2>/dev/null; git -C "$T/co" checkout -q --detach "$B" 2>/dev/null; INSTALL_RC=9 swap; rc=$?
  if [ "$rc" = 21 ] && ! head_is "$L" && ! grep -q "^pnpm install.*in ${L:0:7}" "$STUBLOG"; then ok "swap's way back (move_back): a forged ancestry ($how) is not checked out or installed"
  else bad "move_back with a forged ancestry ($how): exit $rc, head $(git -C "$T/co" rev-parse --short HEAD), result $(res), log: $(cat "$STUBLOG")"; fi
done
# a .git with a commondir (or a gitdir) file makes git read config, refs, grafts, shallow and alternates from ANOTHER folder
fresh; echo x > "$T/co/.git/commondir"; prepare; rc=$?
[ "$rc" = 20 ] && [ "$(res)" = "$cfgwhy" ] && ok "a .git/commondir file: refused (checkout-config)" || bad "commondir file: exit $rc, result $(res)"
fresh; echo x > "$T/co/.git/gitdir"; prepare; refused "a .git/gitdir file"
fresh; rm -rf "$T/common"; common_forge
bash "$APPLY" --restore --checkout "$T/co" --to "$L" --commit "$B" --result "$T/r.json" >/dev/null 2>&1; rc=$?
if [ "$rc" = 20 ] && [ "$(cat "$T/r.json")" = '{"v":1,"ok":false,"step":"restore","why":"checkout-config"}' ] && [ "$(cat "$T/co/.git/HEAD")" = "$B" ]; then ok "restore: a .git whose commondir holds a forged graft is refused, nothing moved"
else bad "commondir graft (restore): exit $rc, result $(cat "$T/r.json" 2>/dev/null), HEAD $(cat "$T/co/.git/HEAD" 2>/dev/null)"; fi
fresh; rm -rf "$T/common"; common_forge; REL="$B" prepare; rc=$?
[ "$rc" = 20 ] && [ "$(res)" = "$cfgwhy" ] && ok "prepare: the same checkout is refused (checkout-config)" || bad "commondir graft (prepare): exit $rc, result $(res)"
