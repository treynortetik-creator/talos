#!/usr/bin/env bash
# One batch of signed files. Keep the submission ID before waiting so a restart can collect the same ticket.
set -euo pipefail
. "$(dirname "$0")/../../../scripts/release-jobs.sh"
DIR="$1" KIND="$2"; shift 2
[ ! -L "$DIR" ] || exit 1
mkdir -p "$DIR"
say() { echo "release-app: $*"; }
auth=(--key "$ASC_KEY_PATH" --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID")
notary() {
  xcrun notarytool "$@" "${auth[@]}" --output-format json 2>/dev/null |
    node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(process.argv[1]==="submit"?r.id||"":r.status||"")' "$1" 2>/dev/null
}
request() {
  local file="$1" mark="$2" hash id status
  hash="$(shasum -a 256 "$file" | cut -d' ' -f1)" || exit 1
  if [ -f "$mark.done" ] && [ "$(cat "$mark.done")" = "$hash" ]; then say "already accepted"; return; fi
  if [ -f "$mark.sent" ] && [ "$(cut -d' ' -f1 "$mark.sent")" = "$hash" ]; then
    id="$(cut -d' ' -f2 "$mark.sent")"
  else
    say "sending to Apple"
    id="$(notary submit "$file" --no-wait)" && [[ "$id" =~ ^[a-zA-Z0-9-]+$ ]] || { say "submission failed"; exit 1; }
    echo "$hash $id" >"$mark.tmp" && mv "$mark.tmp" "$mark.sent" || exit 1
  fi
  say "waiting for Apple"
  status="$(notary wait "$id" --timeout 45m)" || [ "$status" = Invalid ] || { say "could not get Apple's answer"; exit 1; }
  if [ "$status" = Invalid ]; then
    if xcrun notarytool log "$id" "${auth[@]}" 2>/dev/null | release_log >"$mark.tmp" && [ -s "$mark.tmp" ] && mv "$mark.tmp" "$mark.apple.json"; then
      say "Apple did not accept submission $id. See $mark.apple.json"
    else
      say "Apple did not accept submission $id. Could not save Apple's log."
    fi
    rm -f "$mark.sent" "$DIR/../work/signed"
    exit 1
  fi
  [ "$status" = Accepted ] || { say "Apple did not accept submission $id"; exit 1; }
  echo "$hash" >"$mark.tmp" && mv "$mark.tmp" "$mark.done" || exit 1
  say "accepted"
}
for file in "$@"; do
  name="$(basename "$file")"
  mark="$DIR/$name"
  for path in "$mark".{log,sent,done,tmp,apple.json}; do
    [ ! -L "$path" ] || { jobs_stop || :; echo "release-app: $path is a symlink" >&2; exit 1; }
  done
  job_start "$mark.log" request "$file" "$mark"
  if [ "$file" = "$1" ]; then first="$JOB_PID" first_name="$name"; fi
done
if ! release_wait; then
  [ "$JOB_PID" != "$first" ] || name="$first_name"
  say "$name $KIND failed: $(tail -1 "$DIR/$name.log")" >&2
  exit 1
fi
