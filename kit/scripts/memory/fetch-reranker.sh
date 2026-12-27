#!/bin/bash
# fetch-reranker.sh: download the OPT-IN reranker model for `recall.py --rerank`. Nothing else needs it.
#
#   bash scripts/memory/fetch-reranker.sh [--dry-run] [--if-enough-memory] [--max-secs N]
#
#   --if-enough-memory  the installer's default: skip (one line, exit 3) on a computer with under 3 GiB of memory, or when its
#                       memory cannot be read. Without it, an explicit run always downloads.
#   --max-secs N        stop the download after N seconds (the daily index job); the next run goes on where it stopped.
#
# Model: bge-reranker-v2-m3, int8 ONNX export (about 571 MB of disk; about 1.7 GB of RAM while it sorts the top 15, 15-40 s
# per query on 4 CPUs), from the
# onnx-community/bge-reranker-v2-m3-ONNX repository on Hugging Face (a community export of BAAI/bge-reranker-v2-m3;
# read the model card for the licence before you use it). Saved to ${XDG_DATA_HOME:-~/.local/share}/talos/models/
# bge-reranker-v2-m3-int8/. It also needs the semantic search stack (bash scripts/memory/setup.sh): onnxruntime and
# tokenizers come with it. Delete the folder to remove it. Every file must match its SHA-256 below before it counts, one that is there
# already too: a damaged one is fetched again. One download at a time on this computer (the folder is shared by every agent).
# Exit codes: 0 done, 1 error, 3 skipped for memory, 4 another run is downloading it.
set -u
DRY=0; MEMGATE=0; MAX=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --if-enough-memory) MEMGATE=1; shift ;;
    --max-secs) MAX="${2:?--max-secs needs a number}"; shift 2 ;;
    -h|--help) awk 'NR>1 { if ($0 ~ /^#/) print; else exit }' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "usage: fetch-reranker.sh [--dry-run] [--if-enough-memory] [--max-secs N]" >&2; exit 2 ;;
  esac
done
if [ "$MEMGATE" = 1 ]; then
  # the memory THIS system sees (inside WSL, the distro's share of the PC's); TALOS_MEM_BYTES stands in for it in tests
  _mem="${TALOS_MEM_BYTES:-}"
  if [ -z "$_mem" ]; then
    if [ -r /proc/meminfo ]; then _mem="$(awk '/^MemTotal:/ { printf "%.0f", $2 * 1024 }' /proc/meminfo)"
    else _mem="$(sysctl -n hw.memsize 2>/dev/null || true)"; fi
  fi
  _why=""
  case "$_mem" in
    ''|*[!0-9]*) _why="this computer's memory could not be read" ;;
    *) _gib=$(( _mem >> 30 ))
       [ "$_gib" -lt 3 ] && _why="$_gib GiB of memory here; it needs about 2 GB while it sorts" ;;
  esac
  if [ -n "$_why" ]; then
    if [ "$DRY" = 1 ]; then echo "reranker: would be skipped ($_why). Add it later: bash scripts/memory/fetch-reranker.sh"; exit 0; fi
    echo "reranker: skipped ($_why). Add it later: bash scripts/memory/fetch-reranker.sh"; exit 3
  fi
fi
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/talos/models/bge-reranker-v2-m3-int8"
BASE="https://huggingface.co/onnx-community/bge-reranker-v2-m3-ONNX/resolve/6f5ff65298512715a1e669753bc754d2bc8f367b"   # one fixed version, the one the checksums below are of
echo "reranker model: bge-reranker-v2-m3 (int8 ONNX)"
echo "  disk:   about 571 MB in $DEST"
echo "  source: $BASE   (check the model card for its license)"
echo "  files:  tokenizer.json, config.json, onnx/model_int8.onnx"
if [ "$DRY" = 1 ]; then echo "Dry run: nothing was downloaded."; exit 0; fi
command -v curl >/dev/null 2>&1 || { echo "curl not found" >&2; exit 1; }
mkdir -p "$DEST/onnx" || exit 1
HERE="$(cd "$(dirname "$0")" && pwd)"
_tp="$HERE/../_talos_py.sh"; [ ! -f "$_tp" ] || { . "$_tp"; talos_use_python; talos_use_git; talos_mac_network; }   # python3 and git by path, never the Apple stubs (scripts/_talos_py.sh)
# a kernel lock, held by this script and its curl: it ends with them, so a run that was killed never blocks the next one
exec 9>>"$DEST/.lock" || exit 1
_lrc=0; python3 -c 'import fcntl, sys
try: fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
except OSError: sys.exit(75)' 2>/dev/null || _lrc=$?
[ "$_lrc" != 75 ] || { echo "another run is downloading it already"; exit 4; }
good() { [ -s "$1" ] && [ "$({ shasum -a 256 "$1" 2>/dev/null || sha256sum "$1"; } | cut -c1-64)" = "$2" ]; }
fetch() {   # $1, $2 as in get: 28 when time ran out (what came so far is kept), 1 for any other failure
  local f="$DEST/$1" rc=0 again=2 max=0   # 0: no time limit
  [ -z "$MAX" ] || { again=0; max=$(( MAX > SECONDS ? MAX - SECONDS : 1 )); }
  echo "  fetching $1"
  # (a connection that stands still for a minute ends too, so the lock is never held for nothing)
  curl -fL --retry "$again" --connect-timeout 20 --max-time "$max" --speed-limit 1 --speed-time 60 -C - -o "$f.part" "$BASE/$1" || rc=$?
  [ "$rc" = 28 ] && return 28
  [ "$rc" = 0 ] && good "$f.part" "$2" && mv "$f.part" "$f" && return 0
  # broken off or damaged: the next try starts afresh. (No way there without the proxy: what came through it before stays.)
  [ "$rc" != 0 ] && [ "${KEEP:-0}" = 1 ] || rm -f "$f.part"
  return 1
}
get() {   # $1 = path under the repo, $2 = its SHA-256
  local rc=0 KEEP=0
  good "$DEST/$1" "$2" && { echo "  have $1"; return 0; }
  fetch "$1" "$2" || rc=$?
  # with the Mac's proxy: once more without it, if there is time left
  if [ "$rc" != 0 ] && { [ -z "$MAX" ] || [ "$SECONDS" -lt "$MAX" ]; } && [ -n "${TALOS_MAC_PROXY:-}" ] && talos_no_mac_proxy; then
    [ "$rc" != 28 ] || KEEP=1
    fetch "$1" "$2" && return 0
  fi
  [ "$rc" != 28 ] || { echo "download of $1 ran out of time; the next run goes on from there" >&2; return 1; }
  [ "$rc" = 0 ] || { echo "download of $1 failed" >&2; return 1; }
}
get tokenizer.json 8bf8afbfd11306bd872018c53bfdf2e160a56f8edbcf49933324404791c148d3 \
  && get config.json 122e922dcfed6503c8721e6fe1daf090340c3d95ca7f3aa3a72730b321a51cfd \
  && get onnx/model_int8.onnx 912fc1215c2dbff6499700534bd8d31253af01573861abbfc43afd1fab6cce5d || exit 1
: > "$DEST/.checked"   # refresh-index.sh asks for a check of a model that has none
# the install's marker means "wanted and not there yet": done now, so the doctor stops warning
_agent="$(python3 "$HERE/../_agent_root.py" "$0" 2 2>/dev/null)" && [ -n "$_agent" ] && rm -f "$_agent/.index/.rerank-wanted" "$_agent/.index/.rerank-later"
echo "done. Try: python3 scripts/recall.py \"what did we decide about ...\" --rerank"
