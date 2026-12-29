#!/usr/bin/env bash
# test-notify.sh -- notify/talos.sh (thread, --file, word cap, failure exit code).
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }

SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
export HOME="$SB/home"; mkdir -p "$HOME/bin"
talos_test_sandbox "$SB"

cat > "$HOME/bin/talos-app" <<FAKE
#!/bin/bash
{ printf 'ARGC: %s\n' "\$#"; for a in "\$@"; do printf 'ARG: %s\n' "\$a"; done; } >> "$SB/calls"
[ -n "\${FAKE_POST_FAIL:-}" ] && { echo "post failed" >&2; exit 1; }
exit 0
FAKE
chmod +x "$HOME/bin/talos-app"
export PATH="$HOME/bin:$PATH"
T="$KIT/notify/talos.sh"

: > "$SB/calls"
bash "$T" "hello from a job" >/dev/null 2>&1; rc=$?
{ [ "$rc" = 0 ] && grep -qx 'ARG: post' "$SB/calls" && grep -qx 'ARG: inbox' "$SB/calls" && grep -qx 'ARG: hello from a job' "$SB/calls"; } \
  && ok "talos.sh posts the message to the inbox thread through talos-app" || no "talos.sh did not call talos-app post as expected (rc=$rc)" "$(cat "$SB/calls")"

: > "$SB/calls"; TALOS_NOTIFY_THREAD=briefs bash "$T" "x" >/dev/null 2>&1
grep -qx 'ARG: briefs' "$SB/calls" && ok "TALOS_NOTIFY_THREAD picks the thread" || no "thread env ignored" "$(cat "$SB/calls")"
FAKE_POST_FAIL=1 bash "$T" "hello" >/dev/null 2>&1; rc=$?
[ "$rc" != 0 ] && ok "talos.sh exits non-zero when the post fails" || no "talos.sh reported success on a failed post"

: > "$SB/calls"; printf 'a brief\n' > "$SB/brief.md"
bash "$T" --file "$SB/brief.md" "the short caption" >/dev/null 2>&1; rc=$?
{ [ "$rc" = 0 ] && grep -q 'the short caption' "$SB/calls" && grep -q "(file on the Mac: $SB/brief.md)" "$SB/calls"; } \
  && ok "--file PATH \"caption\" posts the caption and names the file on the Mac" || no "--file path wrong (rc=$rc)" "$(cat "$SB/calls")"
bash "$T" --file "$SB/does-not-exist.md" "x" >/dev/null 2>&1 && no "--file with a missing file succeeded" || ok "--file with a missing file fails clearly"

printf '#!/bin/bash\nprintf "%%s" "$3" > "%s/sent"\n' "$SB" > "$SB/raw-bin"; chmod +x "$SB/raw-bin"
sent(){ rm -f "$SB/sent"; TALOS_NOTIFY_WORD_CAP=9999 TALOS_APP_BIN="$SB/raw-bin" bash "$T" "$@" 2>&1 >/dev/null; }
pathline="(file on the Mac: $SB/brief.md)"
sent --file "$SB/brief.md" "$(python3 -c "print('word '*800)")" >/dev/null
{ [ "$(tail -n 1 "$SB/sent")" = "$pathline" ] && [ "$(wc -c < "$SB/sent" | tr -d ' ')" = 4000 ] && [ "$(head -c 9 "$SB/sent")" = 'word word' ]; } \
  && ok "--file with a 4,000 character caption keeps the whole path line and cuts the caption" || no "the path line was lost behind a long caption" "$(tail -c 80 "$SB/sent")"
THIN="/usr/bin:/bin"
mkdir -p "$HOME/.bun/bin" "$HOME/.config/talos"
mv "$HOME/bin/talos-app" "$HOME/.bun/bin/talos-app"
: > "$SB/calls"
env -i HOME="$HOME" PATH="$THIN" bash "$T" "thin path, bun fallback" >/dev/null 2>&1; rc=$?
{ [ "$rc" = 0 ] && grep -qx 'ARG: thin path, bun fallback' "$SB/calls"; } \
  && ok "a Chronos-like PATH without ~/.bun/bin still finds talos-app there" || no "bun fallback failed (rc=$rc)" "$(cat "$SB/calls")"
echo "  notify: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
