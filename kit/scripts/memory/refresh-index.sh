#!/bin/bash
# refresh-index.sh: refresh this agent's semantic memory index. Run daily by the talos-memory-index Chronos
# job, which is a plain command job (Chronos 0.2.1+): no Claude session starts, so it spends no plan usage.
# You can run it by hand too.
#
#   bash scripts/memory/refresh-index.sh [--fetch]
#
#   --fetch   also download what is still to come (below), as the job always does. Without it nothing here downloads: the morning
#             brief and the weekly check run this too, and wait for it.
#
# Incremental: with nothing changed it takes about a second and never loads the model, plus, only when
# the reranker model is downloaded and was never timed, one timed rerank (can take minutes; not on battery; mem_rerank.py --probe). Writes only
# <agent folder>/.index/. A new install leaves .index/.rerank-later instead of downloading the reranker model (571 MB): the job fetches it
# once the agent has RERANK_MIN_NOTES notes, not on battery; a download that fails or runs out of time goes on another day.
# A model that was never checked against its checksum is checked once, and fetched again when it is damaged.
# A new install also leaves .index/.search-later instead of making the owner wait for the search itself (about 230 MB): --fetch then
# sets it up, not on battery, at most one try an hour. Talos starts it ten minutes after the agent's first answer, and the job is the second
# chance (never in the first hour: a setup at 06:41 has the line to itself).
# Until it is there, exit 0 with one line: nothing is wrong, search goes by words. Exit 0 = index fresh. Exit 1 = memory search is not installed, or the indexer failed
# (the message says which); Chronos then marks the day failed and notifies you per the job's notify setting.
set -u
FETCH=0; [ "${1:-}" != --fetch ] && [ "${CHRONOS_JOB:-}" != talos-memory-index ] || FETCH=1
HERE="$(cd "$(dirname "$0")" && pwd)"
_tp="$HERE/../_talos_py.sh"; [ ! -f "$_tp" ] || { . "$_tp"; talos_use_python; talos_use_git; }   # python3 and git by path, never the Apple stubs (scripts/_talos_py.sh)
AGENT_DIR="$(python3 "$HERE/../_agent_root.py" "$0" 2 2>/dev/null)" || AGENT_DIR="$(cd "$HERE/../.." && pwd)"   # the agent folder, not the plugin release
VENV="${XDG_DATA_HOME:-$HOME/.local/share}/talos/venv"
MARK="$AGENT_DIR/.index/.search-later"; TRIED="$AGENT_DIR/.index/.search-tried"
if [ -f "$MARK" ]; then
  later() { echo "meaning search comes later by itself ($1); search by words works now, nothing to do"; exit 0; }
  [ "$FETCH" = 1 ] || later "not from here"
  ! /usr/bin/pmset -g batt 2>/dev/null | grep -q "'Battery Power'" || later "on battery"
  [ -z "$(find "$TRIED" -mmin -60 2>/dev/null)" ] || later "tried less than an hour ago"
  [ "${CHRONOS_JOB:-}" != talos-memory-index ] || [ -z "$(find "$MARK" -mmin -60 2>/dev/null)" ] || later "this agent is new"
  : > "$TRIED"; _src=0
  case "$(head -n 1 "$MARK")" in base) _model=base ;; small) _model=small ;; *) _model=auto ;; esac
  nice -n 10 bash "$HERE/setup.sh" --agent-dir "$AGENT_DIR" --embed-model "$_model" --no-job --no-wait > "$AGENT_DIR/.index/setup.log" 2>&1 || _src=$?
  [ "$_src" != 4 ] || { rm -f "$TRIED"; later "it is being set up"; }   # the packages and the model are shared
  [ "$_src" = 0 ] || later "the setup did not work this time, see .index/setup.log"
  rm -f "$MARK" "$TRIED"
fi
if [ ! -x "$VENV/bin/python" ] || [ ! -f "$VENV/.talos-memory-ok" ]; then
  echo "memory search is not installed (bash $AGENT_DIR/scripts/memory/setup.sh)"
  exit 1
fi
cd "$AGENT_DIR" || exit 1
"$VENV/bin/python" "$AGENT_DIR/scripts/memory/mem_index.py" --quiet; rc=$?
# the reranker re-sorts the 15 best notes of a search, so with few notes there is nothing for it to do
RERANK_MIN_NOTES=50
LATER="$AGENT_DIR/.index/.rerank-later"
RDEST="${XDG_DATA_HOME:-$HOME/.local/share}/talos/models/bge-reranker-v2-m3-int8"
if [ "$rc" = 0 ] && [ "$FETCH" = 1 ] && ! /usr/bin/pmset -g batt 2>/dev/null | grep -q "'Battery Power'"; then
  _want=0; [ -s "$RDEST/onnx/model_int8.onnx" ] && [ ! -f "$RDEST/.checked" ] && _want=1
  if [ "$_want" = 0 ] && [ -f "$LATER" ]; then
    _n="$("$VENV/bin/python" -c 'import sqlite3, sys, urllib.parse as u; print(sqlite3.connect("file:%s?mode=ro" % u.quote(sys.argv[1]), uri=True).execute("SELECT count(*) FROM files").fetchone()[0])' "$AGENT_DIR/.index/memory.db" 2>/dev/null)"
    case "$_n" in ''|*[!0-9]*) _n=0 ;; esac
    [ "$_n" -lt "$RERANK_MIN_NOTES" ] || _want=1
  fi
  if [ "$_want" = 1 ]; then
    _rrc=0; bash "$AGENT_DIR/scripts/memory/fetch-reranker.sh" --if-enough-memory --max-secs 1500 >/dev/null 2>&1 || _rrc=$?
    [ "$_rrc" != 3 ] || rm -f "$LATER"   # 3: too little memory here, so never (a finished download removes the mark itself)
  fi
fi
# the reranker's speed, timed once, when its model is downloaded and the index is fresh (the probe skips when it was measured before)
RMD="${TALOS_RERANK_MODEL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/talos/models/bge-reranker-v2-m3-int8}"
if [ "$rc" = 0 ] && [ -f "$RMD/tokenizer.json" ] && [ -f "$RMD/onnx/model_int8.onnx" ]; then
  "$VENV/bin/python" "$AGENT_DIR/scripts/memory/mem_rerank.py" --probe "$AGENT_DIR" || true
fi
exit "$rc"
