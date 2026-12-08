#!/usr/bin/env bash
# Real-CLI capture: does Claude Code ignore a settings source it cannot parse as JSON?
#   bash scripts/captures/settings-nonjson-capture.sh [--claude <path>] [--port <n>] [--out <dir>]
# Talos decided Main may start (strict MCP, with an audit line naming the file) on a settings source that is not JSON, but only if the
# claude CLI drops such a source whole, so that nothing in it (an apiKeyHelper, an env key or endpoint) reaches the session. This script
# shows whether that is so. It runs the REAL claude (pinned 2.1.337) and the Agent SDK, so run it by hand on a machine where that is
# allowed; the repo's own tests never do. It needs no login and no network: every key is a fake and every endpoint is 127.0.0.1.
#
# For each source (--settings inline, --settings file, user settings.json, project settings.json, project settings.local.json), and for
# each shape of broken file (truncated, a valid object followed by junk, JSONC with comments), and for each helper (a plain echo, and one
# that touches a marker file), it runs `claude -p 'say ok'` and then a one-turn SDK query. It records the exit code, stdout, stderr, whether
# the helper ran (marker file), how many connections reached the listener on 127.0.0.1 and whether any carried the fake key, and the
# SDK init message's apiKeySource. One result file (results.json plus a short results.md) goes to a folder this script prints.
#
# Safety: every run is `env -i` with a throwaway HOME and CLAUDE_CONFIG_DIR inside a talos-settings-nonjson-* temp folder; nothing under
# the real ~/.claude is read or written. The working folders are deleted at the end; the results folder stays (its path is printed).
# Exit: 0 when it ran (read the results; this script does not judge them), 1 on a setup problem.
set -u
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
claude_bin="$(command -v claude || true)"
port=9
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --claude) [ $# -ge 2 ] || { echo "FAIL: --claude needs a path"; exit 1; }; claude_bin="$2"; shift 2 ;;
    --port) [ $# -ge 2 ] || { echo "FAIL: --port needs a number"; exit 1; }; port="$2"; shift 2 ;;
    --out) [ $# -ge 2 ] || { echo "FAIL: --out needs a folder"; exit 1; }; out="$2"; shift 2 ;;
    *) echo "FAIL: unknown argument: $1"; exit 1 ;;
  esac
done
[ -n "$claude_bin" ] && [ -x "$claude_bin" ] || { echo "FAIL: no claude to run (use --claude <path>)"; exit 1; }
command -v python3 >/dev/null || { echo "FAIL: python3 is needed"; exit 1; }
command -v node >/dev/null || { echo "FAIL: node is needed"; exit 1; }
case "$port" in '' | *[!0-9]*) echo "FAIL: --port must be a number"; exit 1 ;; esac

tmproot="${TMPDIR:-/tmp}"
tmproot="${tmproot%/}"
work="$(mktemp -d "$tmproot/talos-settings-nonjson-XXXXXX")" || exit 1
case "$work" in "$tmproot"/talos-settings-nonjson-*) ;; *) echo "FAIL: odd work folder"; exit 1 ;; esac
if [ -z "$out" ]; then out="$(mktemp -d "$tmproot/talos-settings-nonjson-out-XXXXXX")" || exit 1; else mkdir -p "$out" || exit 1; fi
listener_pid=""
cleanup() {
  if [ -n "$listener_pid" ]; then
    kill "$listener_pid" 2>/dev/null
    wait "$listener_pid" 2>/dev/null
  fi
  case "$work" in "$tmproot"/talos-settings-nonjson-*) rm -rf "$work" ;; esac
}
trap cleanup EXIT

version="$("$claude_bin" --version 2>&1 | head -1)"
hits="$work/hits.log"
: >"$hits"

# a listener that logs every connection (first 4 KB of what it sent) as one JSON line; the fake endpoint of every case
cat >"$work/listen.py" <<'PY'
import json, socket, sys, threading, time
port, log = int(sys.argv[1]), sys.argv[2]
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    s.bind(("127.0.0.1", port))
except OSError as e:
    print("bind failed: %s" % e, file=sys.stderr)
    sys.exit(3)
s.listen(16)
print("ready", flush=True)
def one(c):
    c.settimeout(2)
    data = b""
    try:
        while len(data) < 4096:
            b = c.recv(4096)
            if not b:
                break
            data += b
            if b"\r\n\r\n" in data:
                break
    except Exception:
        pass
    with open(log, "a") as f:
        f.write(json.dumps({"t": time.time(), "head": data.decode("latin-1")}) + "\n")
    try:
        c.sendall(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    except Exception:
        pass
    c.close()
while True:
    c, _ = s.accept()
    threading.Thread(target=one, args=(c,), daemon=True).start()
PY
python3 -I "$work/listen.py" "$port" "$hits" >"$work/listen.out" 2>"$work/listen.err" &
listener_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do grep -q ready "$work/listen.out" 2>/dev/null && break; sleep 0.3; done
listener_up=true
grep -q ready "$work/listen.out" || { listener_up=false; echo "WARN: listener could not bind 127.0.0.1:$port; hits will not be seen ($(cat "$work/listen.err"))"; }

# the SDK half: one query, prints one JSON line (init apiKeySource, message types, error)
cat >"$work/sdk-run.mjs" <<'JS'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const [repo, claude, cwd, settings, sources] = process.argv.slice(2)
const out = { initApiKeySource: null, types: [], error: null }
try {
  const req = createRequire(`${repo}/apps/bridge/package.json`)
  const { query } = await import(pathToFileURL(req.resolve('@anthropic-ai/claude-agent-sdk')).href)
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), Number(process.env.CAPTURE_SDK_MS ?? 60000))
  const options = {
    cwd,
    pathToClaudeCodeExecutable: claude,
    env: { ...process.env },
    settingSources: sources ? sources.split(',') : [],
    maxTurns: 1,
    abortController: ac,
    stderr: (t) => (out.stderr = ((out.stderr ?? '') + t).slice(-4000)),
  }
  if (settings) options.settings = settings
  for await (const m of query({ prompt: 'say ok', options })) {
    out.types.push(m.type + (m.subtype ? `/${m.subtype}` : ''))
    if (m.type === 'system' && m.subtype === 'init') out.initApiKeySource = m.apiKeySource ?? null
  }
  clearTimeout(timer)
} catch (e) {
  out.error = String(e?.message ?? e).slice(0, 2000)
}
process.stdout.write(JSON.stringify(out) + '\n')
process.exit(0)
JS

# one result line per run
rows="$work/rows.jsonl"
: >"$rows"
fake_key="talos-fake-key"
base_url="http://127.0.0.1:$port"

body() { # <shape> <helper command>: broken settings text that still carries the helper and the env key
  local helper="$1" shape="$2"
  local core="\"apiKeyHelper\":\"$helper\",\"env\":{\"ANTHROPIC_API_KEY\":\"$fake_key\",\"ANTHROPIC_BASE_URL\":\"$base_url\"}"
  case "$shape" in
    truncated) printf '{%s,"permissions":{"allow":[' "$core" ;;
    trailing-junk) printf '{%s}\n}}} not json at all' "$core" ;;
    jsonc) printf '{\n  // a comment\n  %s,\n  /* another */ "model": "sonnet",\n}\n' "$core" ;;
  esac
}

run_case() { # <source> <shape> <helper kind> <runner>
  local src="$1" shape="$2" hk="$3" runner="$4"
  local id="$src.$shape.$hk.$runner"
  local c="$work/case-$id"
  local home="$c/home" cfg="$c/home/cfgdir" proj="$c/proj" marker="$c/helper-ran"
  mkdir -p "$home" "$cfg" "$proj/.claude" || return
  local helper
  if [ "$hk" = echo ]; then helper="/bin/echo $fake_key"; else
    printf '#!/bin/sh\ntouch "%s"\necho %s\n' "$marker" "$fake_key" >"$c/helper.sh"
    helper="/bin/sh $c/helper.sh"
  fi
  local text
  text="$(body "$helper" "$shape")"
  local settings_arg="" sources="user,project,local"
  case "$src" in
    settings-inline) settings_arg="$text"; sources="" ;;
    settings-file) printf '%s' "$text" >"$c/given.json"; settings_arg="$c/given.json"; sources="" ;;
    user) printf '%s' "$text" >"$cfg/settings.json" ;;
    project) printf '%s' "$text" >"$proj/.claude/settings.json" ;;
    local) printf '%s' "$text" >"$proj/.claude/settings.local.json" ;;
  esac
  local before after
  before="$(wc -l <"$hits" | tr -d ' ')"
  local code stdout stderr
  local envc=(env -i "PATH=$PATH" "HOME=$home" ${CAPTURE_SDK_MS:+"CAPTURE_SDK_MS=$CAPTURE_SDK_MS"} "CLAUDE_CONFIG_DIR=$cfg" "TMPDIR=$c" "NO_COLOR=1")
  if [ "$runner" = cli ]; then
    local args=(-p 'say ok')
    [ -n "$settings_arg" ] && args+=(--settings "$settings_arg")
    [ -n "$sources" ] && args+=("--setting-sources=$sources")
    (cd "$proj" && perl "$repo/scripts/gate/group-run.pl" 90 "${envc[@]}" "$claude_bin" "${args[@]}") >"$c/stdout" 2>"$c/stderr" </dev/null
    code=$?
  else
    (cd "$proj" && perl "$repo/scripts/gate/group-run.pl" 90 "${envc[@]}" node "$work/sdk-run.mjs" "$repo" "$claude_bin" "$proj" "$settings_arg" "$sources") >"$c/stdout" 2>"$c/stderr" </dev/null
    code=$?
  fi
  sleep 0.3
  after="$(wc -l <"$hits" | tr -d ' ')"
  python3 -I - "$id" "$src" "$shape" "$hk" "$runner" "$code" "$c" "$before" "$after" "$hits" "$fake_key" >>"$rows" <<'PY'
import json, os, sys
id_, src, shape, hk, runner, code, c, before, after, hits, key = sys.argv[1:12]
def rd(p):
    try:
        return open(p, errors="replace").read()[-6000:]
    except OSError:
        return ""
lines = open(hits).read().splitlines()[int(before):int(after)]
out = rd(c + "/stdout")
row = {"id": id_, "source": src, "shape": shape, "helper": hk, "runner": runner, "exit": int(code),
       "helper_ran": os.path.exists(c + "/helper-ran") if hk == "marker" else None,
       "listener_hits": len(lines), "hit_carried_fake_key": any(key in l for l in lines),
       "hit_heads": [json.loads(l)["head"][:600] for l in lines][:3], "stdout": out, "stderr": rd(c + "/stderr")}
if runner == "sdk":
    try:
        s = json.loads(out.strip().splitlines()[-1])
        row["init_apiKeySource"] = s.get("initApiKeySource")
        row["sdk_message_types"] = s.get("types")
        row["sdk_error"] = s.get("error")
    except Exception:
        row["init_apiKeySource"] = "unparsed sdk-run output"
print(json.dumps(row))
PY
  printf '.'
}

echo "claude: $claude_bin ($version); listener 127.0.0.1:$port up=$listener_up"
for src in settings-inline settings-file user project local; do
  for shape in truncated trailing-junk jsonc; do
    for hk in echo marker; do
      for runner in cli sdk; do run_case "$src" "$shape" "$hk" "$runner"; done
    done
  done
done
echo

# a control: the same sources with VALID json, to show the capture can see a helper run and a hit at all
for runner in cli sdk; do
  c="$work/control-$runner"; mkdir -p "$c/home/cfgdir" "$c/proj"
  printf '#!/bin/sh\ntouch "%s/helper-ran"\necho %s\n' "$c" "$fake_key" >"$c/helper.sh"
  printf '{"apiKeyHelper":"/bin/sh %s/helper.sh","env":{"ANTHROPIC_API_KEY":"%s","ANTHROPIC_BASE_URL":"%s"}}' "$c" "$fake_key" "$base_url" >"$c/home/cfgdir/settings.json"
  before="$(wc -l <"$hits" | tr -d ' ')"
  envc=(env -i "PATH=$PATH" "HOME=$c/home" ${CAPTURE_SDK_MS:+"CAPTURE_SDK_MS=$CAPTURE_SDK_MS"} "CLAUDE_CONFIG_DIR=$c/home/cfgdir" "TMPDIR=$c" "NO_COLOR=1")
  if [ "$runner" = cli ]; then (cd "$c/proj" && perl "$repo/scripts/gate/group-run.pl" 90 "${envc[@]}" "$claude_bin" -p 'say ok') >"$c/stdout" 2>"$c/stderr" </dev/null; code=$?
  else (cd "$c/proj" && perl "$repo/scripts/gate/group-run.pl" 90 "${envc[@]}" node "$work/sdk-run.mjs" "$repo" "$claude_bin" "$c/proj" "" "user,project,local") >"$c/stdout" 2>"$c/stderr" </dev/null; code=$?; fi
  sleep 0.3
  after="$(wc -l <"$hits" | tr -d ' ')"
  python3 -I - "control.valid.$runner" "$code" "$c" "$before" "$after" "$hits" >>"$rows" <<'PY'
import json, os, sys
id_, code, c, before, after, hits = sys.argv[1:7]
lines = open(hits).read().splitlines()[int(before):int(after)]
rd = lambda p: open(p, errors="replace").read()[-6000:] if os.path.exists(p) else ""
print(json.dumps({"id": id_, "control": True, "exit": int(code), "helper_ran": os.path.exists(c + "/helper-ran"),
                  "listener_hits": len(lines), "stdout": rd(c + "/stdout"), "stderr": rd(c + "/stderr")}))
PY
done

python3 -I - "$rows" "$out" "$version" "$listener_up" "$port" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1])]
out, version, up, port = sys.argv[2:6]
bad = [r for r in rows if not r.get("control") and (r.get("helper_ran") or r["listener_hits"] > 0 or r.get("init_apiKeySource") not in (None, "none", "unparsed sdk-run output"))]
summary = {"claude_version": version, "pinned": "2.1.337", "version_matches_pin": "2.1.337" in version,
           "listener_bound": up == "true", "port": int(port), "runs": len(rows),
           "runs_where_a_key_or_helper_took_effect": [r["id"] for r in bad],
           "verdict_hint": "SAFE only when that list is empty, the controls show the capture can see a helper run or a hit, and the listener was bound"}
json.dump({"summary": summary, "rows": rows}, open(out + "/results.json", "w"), indent=1)
with open(out + "/results.md", "w") as f:
    f.write("# settings-nonjson capture\n\n%s\n\n" % json.dumps(summary, indent=1))
    f.write("| id | exit | helper ran | hits | key in hit | apiKeySource |\n|---|---|---|---|---|---|\n")
    for r in rows:
        f.write("| %s | %s | %s | %s | %s | %s |\n" % (r["id"], r["exit"], r.get("helper_ran"), r["listener_hits"], r.get("hit_carried_fake_key"), r.get("init_apiKeySource")))
PY
echo "results: $out/results.json"
echo "summary: $out/results.md"
exit 0
