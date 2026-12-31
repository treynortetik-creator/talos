"""
chronos_runlog: the Chronos usage meter. Python 3.9+, standard library only.

bin/chronos-run.sh launches claude with `--output-format=stream-json --verbose` and then calls

    bin/chronos record --raw RAW --log LOG --err ERR --id JOB --kind schedule|event \\
        --start EPOCH --end EPOCH --rc N --timed-out 0|1 [--ttype T --thash H] --marker-path P

which (1) turns the JSONL stream into the plain-text LOG that the UI and humans read (final text, then stderr),
(2) appends one row to <home_dir>/runs.jsonl, (3) saves the newest `rate_limit_event` to <home_dir>/rate-limits.json,
and (4) prints  ok  or  fail  on stdout. It never raises into the caller: the worst case is a raw log.

Why stream-json and not plain json: only the stream carries `rate_limit_event` (the 7-day and 5-hour utilisation),
and a run killed by the watchdog still leaves a readable partial log. The field names below were checked against
Claude Code 2.1.x. If a future version changes the shape the parser degrades to "usage unknown" and keeps the
raw output as the log; it can never change the outcome of a run.

The same module reads the file back for the UI (read_rows / summarize).
"""
import argparse
import contextlib
import datetime
import fcntl
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time

import chronoslib as C


def _iso(ts):
    return datetime.datetime.fromtimestamp(ts).isoformat(timespec="seconds")


def parse_stream(path):
    """-> dict(result, text, init_model, rate, parsed). Tolerates junk lines and truncated output."""
    out = {"result": None, "text": "", "init_model": None, "rate": None, "parsed": 0, "last_assistant": "", "tool_uses": 0}
    try:
        fh = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return out
    with fh:
        for line in fh:
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if not isinstance(d, dict):
                continue
            out["parsed"] += 1
            t = d.get("type")
            if t == "result":
                out["result"] = d
            elif t == "system" and d.get("subtype") == "init":
                out["init_model"] = d.get("model")
            elif t == "rate_limit_event" and isinstance(d.get("rate_limit_info"), dict):
                out["rate"] = d["rate_limit_info"]
            elif t == "assistant":
                try:
                    out["tool_uses"] += sum(1 for c in (d.get("message") or {}).get("content") or [] if isinstance(c, dict) and c.get("type") == "tool_use")
                except Exception:
                    pass
                try:
                    texts = [c.get("text", "") for c in (d.get("message") or {}).get("content") or [] if isinstance(c, dict) and c.get("type") == "text"]
                    if any(texts):
                        out["last_assistant"] = "\n".join(x for x in texts if x)
                except Exception:
                    pass
    return out


def empty_stream():
    return {"result": None, "text": "", "init_model": None, "rate": None, "parsed": 0, "last_assistant": "", "tool_uses": 0}


def build_row(a, ps):
    if getattr(a, "command", 0):
        # a command job: no Claude, so no tokens or cost; the row exists so the run history stays complete
        return {
            "job": a.id, "kind": a.kind, "command": True,
            "start": _iso(a.start), "end": _iso(a.end), "start_ts": a.start, "duration_s": max(0, a.end - a.start),
            "exit": a.rc, "timed_out": bool(a.timed_out), "model": "(command)", "model_flag": None,
            "input_tokens": 0, "output_tokens": 0, "cache_creation_tokens": 0, "cache_read_tokens": 0,
            "cost_usd": 0, "num_turns": None, "is_error": None, "usage_missing": False, "denials": 0,
            "trigger": None, "session_id": None, "log": os.path.basename(a.log),
        }
    res = ps["result"] or {}
    usage = res.get("usage") or {}
    mu = res.get("modelUsage") or {}
    model = "+".join(mu.keys()) if mu else (ps["init_model"] or None)
    if not model:
        model = a.model_flag or "default"
    return {
        "job": a.id, "kind": a.kind,
        "start": _iso(a.start), "end": _iso(a.end), "start_ts": a.start, "duration_s": max(0, a.end - a.start),
        "exit": a.rc, "timed_out": bool(a.timed_out), "model": model, "model_flag": a.model_flag or None,
        "input_tokens": int(usage.get("input_tokens") or 0), "output_tokens": int(usage.get("output_tokens") or 0),
        "cache_creation_tokens": int(usage.get("cache_creation_input_tokens") or 0),
        "cache_read_tokens": int(usage.get("cache_read_input_tokens") or 0),
        "cost_usd": res.get("total_cost_usd"), "num_turns": res.get("num_turns"), "is_error": bool(res.get("is_error")) if res else None,
        "usage_missing": not bool(res), "denials": len(res.get("permission_denials") or []),
        "trigger": ({"type": a.ttype, "hash": a.thash} if a.thash else None),
        "session_id": res.get("session_id"), "log": os.path.basename(a.log),
    }


def denial_count(ps):
    return len((ps["result"] or {}).get("permission_denials") or [])


def all_denied(ps):
    """True when the run tried tools and the permission system refused every attempt: a restricted job that could do none of
    its work. Counted from the stream (tool_use blocks) against the result's permission_denials."""
    d = denial_count(ps)
    return d > 0 and ps["tool_uses"] > 0 and d >= ps["tool_uses"]


# Claude Code's own plan-limit wording, and nothing wider: a gh, MCP-server or billing line that says "rate limit exceeded" is not the plan's limit.
LIMIT_TEXT_RE = re.compile(r"claude (ai )?usage limit reached|you['\u2019]ve hit your (usage |session |weekly |opus |sonnet )?limit|\b(5-hour|five-hour|weekly|session|opus|sonnet) limit reached", re.I)
LIMIT_STATUSES = ("rejected", "limit_reached", "blocked")
WINDOW_CAP_S = {"five_hour": 6 * 3600, "seven_day": 8 * 86400}    # the longest a hold may last: the 5-hour window and the weekly one, plus slack
DEFAULT_HOLD_S = 3600                                             # no reset time known
UNKNOWN_TYPE_CAP_S = 6 * 3600


def usage_limit_evidence(cfg, a, ps, raw_text):
    """A launch stopped by the plan's usage limit -> {"reset": epoch or None, "type": "five_hour"|"seven_day"|None}; otherwise None
    (never a guess). Evidence is only (1) a rate-limit event in this run's own stream, or a rate-limit record written since the run started,
    whose status says the limit was hit, or (2) Claude Code's own limit wording in the run's output or its error stream. A record that is old,
    or only a warning, is not evidence. The reset is that of the WINDOW that was rejected (rateLimitType); a record that names no window gets
    the nearest reset, never the farthest."""
    def reset_of(rec, typ):
        uw = rec.get("unifiedWindows") or {}
        w = rec.get(typ) if isinstance(rec.get(typ), dict) else uw.get(typ)
        got = [w.get("resetsAt")] if isinstance(w, dict) else []
        if (rec.get("rateLimitType") or rec.get("rate_limit_type")) == typ:
            got.append(rec.get("resetsAt"))
        got = [float(x) for x in got if isinstance(x, (int, float)) and not isinstance(x, bool) and x > a.end]
        return min(got) if got else None

    def hit(rec):
        if not isinstance(rec, dict) or str(rec.get("status") or "").lower() not in LIMIT_STATUSES:
            return None
        typ = rec.get("rateLimitType") or rec.get("rate_limit_type")
        if typ in WINDOW_CAP_S:
            return {"reset": reset_of(rec, typ), "type": typ}
        nearest = [r for r in (reset_of(rec, t) for t in WINDOW_CAP_S) if r is not None]
        top = rec.get("resetsAt")
        if isinstance(top, (int, float)) and not isinstance(top, bool) and top > a.end:
            nearest.append(float(top))
        return {"reset": min(nearest) if nearest else None, "type": None}
    stalled = getattr(a, "launch_stalled", 0)
    res = ps["result"] or {}
    if not stalled:
        # Replaying a run that already did work could repeat a side effect. A quick exit needs its OWN
        # terminal error, never the shared rate file, a tool's output, a timeout or a killed process.
        if (a.timed_out or getattr(a, "interrupted", "") or not 0 <= a.rc < 126 or ps["tool_uses"]
                or res.get("num_turns") not in (None, 0, 1) or (res.get("usage") or {}).get("output_tokens")
                or (res and not res.get("is_error")) or (not res and not a.rc)
                or (ps["last_assistant"] and not LIMIT_TEXT_RE.match(ps["last_assistant"]))):
            return None
    found = hit(ps["rate"])
    if not found and stalled:
        try:
            with open(cfg["rate_file"], encoding="utf-8") as fh:
                rec = json.load(fh)
            if isinstance(rec, dict) and float(rec.get("captured_ts") or 0) >= a.start:
                found = hit(rec)
        except (OSError, ValueError, TypeError):
            pass
    if not found:
        err = ""
        try:
            with open(a.err, encoding="utf-8", errors="replace") as fh:
                err = fh.read()
        except OSError:
            pass
        if stalled:
            matched = LIMIT_TEXT_RE.search(raw_text + "\n" + err)
        else:
            text = str(res.get("result") or "") if res else err or (raw_text if not ps["parsed"] else "")
            matched = LIMIT_TEXT_RE.match(text.strip().removeprefix("Error: "))
        if matched:
            found = {"reset": None, "type": None}
    return found


# Claude Code's own wording when it found no sign-in ("Not logged in \u00b7 Please run /login"). "not logged into any GitHub hosts" (gh) is not it.
LOGIN_TEXT_RE = re.compile(r"\bnot logged in\b[^\n]*/(login|status)|\bplease run /login\b", re.I)
SIGN_IN_SUMMARY = ("The Claude sign-in was not found on this Mac, so the run could not start. This is not a permissions problem: "
                   "do not widen the job's permissions. Sign in to Claude Code, then press Run now.")


def login_failure(a, ps, raw_text, err):
    """True when a failed run ended because Claude Code found no sign-in. Evidence is its own wording in the final error result; with no
    result, in the error stream, or in the raw output only when none of it parsed as a stream (plain text). A run the watchdog killed is
    never classified, and a stream's tool output (gh saying it is not logged in) is not evidence."""
    if getattr(a, "timed_out", 0):
        return False
    res = ps["result"]
    if res:
        return bool(res.get("is_error")) and bool(LOGIN_TEXT_RE.search(str(res.get("result") or "")))
    return bool(LOGIN_TEXT_RE.search(err + ("\n" + raw_text if not ps["parsed"] else "")))


def limit_hold_seconds(found, now):
    """How long the job rests: to a minute after the rejected window's reset, never past that window's cap; an hour when no reset is known."""
    if not found or found.get("reset") is None:
        return DEFAULT_HOLD_S
    cap = WINDOW_CAP_S.get(found.get("type"), UNKNOWN_TYPE_CAP_S)
    return int(min(max(found["reset"] - now + 60, 60), cap))


def retry_verdict(cfg, job, ds, kind, hold_s, at):
    """What is true of a job whose run the plan's limit stopped, once it rests `hold_s` seconds from `at`:
    "retry" (the tick starts it again inside its catch-up window), "late" (the window ends first: nothing starts it again today),
    "late_once" (the same for a one-time job, which is never started again by itself), "event" (an event run is never replayed),
    "manual" (a Run now key: only Run now starts it)."""
    if kind == "event":
        return "event"
    try:
        day = datetime.date.fromisoformat(str(ds)[:10])
        for key, fire in C.slots(job, day):
            if key == ds:
                grace = C.session_wait_min(cfg, job)
                utc = C.localize(at).astimezone(datetime.timezone.utc) + datetime.timedelta(seconds=hold_s)
                back = utc.astimezone(C.zone_info()).replace(tzinfo=None)     # the hold is real seconds, like the window
                if C.reached(fire, back, grace) and C.window_open(fire, back, job):
                    return "retry"
                return "late_once" if job.get("once") else "late"
    except (ValueError, TypeError, KeyError, AttributeError):
        pass
    return "manual"


# why a run was ended from outside (`interrupt_runs`), as its row's `reason` and as the words in the list of runs
INTERRUPT_SUMMARY = {"moved": "Interrupted: your agent moved to another Mac during the run.",
                     "removed": "Interrupted: Talos was removed from this Mac during the run.",
                     "crashed": "It was cut off before it was finished, for example by a crash or a restart."}

LIMIT_PREFIX = "The plan's usage limit was reached, so it did not start."
LIMIT_SUMMARY = {
    "retry": "It will run again by itself after the reset.",
    "late": "Its catch-up window ends before the reset, so it will not run by itself today; press Run now after the reset.",
    "late_once": "This one-time job will not run by itself (its window ends before the reset); it is still on, so press Run now after the reset.",
    "manual": "Press Run now after the reset.",
    "event": "An event run is not repeated.",
}


def write_log(a, ps, raw_text):
    res = ps["result"]
    if getattr(a, "usage_limited", None):
        body = "[chronos: the plan's usage limit was reached, so the run did not start. Background runs are not blocked.]"
    elif getattr(a, "launch_stalled", 0):
        body = "[chronos: launch stalled. No output and no CPU progress, so the run was killed and background runs are paused.]"
        if ps["last_assistant"]:
            body = ps["last_assistant"] + "\n" + body
    elif res is not None:
        body = str(res.get("result") or "")
        if res.get("is_error"):
            body = "[claude reported an error: %s]\n%s" % (res.get("subtype") or "error", body)
        if (a.kind == "event" or getattr(a, "restricted", 0)) and denial_count(ps):
            body = body.rstrip("\n") + "\n\n[chronos: the permission system refused %d tool call(s) in this run%s]" % (
                denial_count(ps), "; EVERY tool call was refused, so the job did none of its work" if all_denied(ps) else "")
    elif ps["parsed"]:
        body = (ps["last_assistant"] + "\n" if ps["last_assistant"] else "") + "[no final result: the run ended early (killed or crashed); partial output above]"
    else:
        body = raw_text  # not a stream at all (claude printed plain text or an error): keep it verbatim
    err = ""
    try:
        with open(a.err, encoding="utf-8", errors="replace") as fh:
            err = fh.read().strip()
    except OSError:
        pass
    # claude prints this harmless notice when stdin is empty; drop it so logs stay clean
    err = "\n".join(l for l in err.split("\n") if "no stdin data received" not in l).strip()
    text = body.rstrip("\n") + "\n"
    if err:
        text += "\n--- stderr ---\n" + err + "\n"
    tmp = a.log + ".tmp.%d" % os.getpid()
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, a.log)


def save_rate(cfg, a, rate):
    if not rate:
        return
    uw = rate.get("unifiedWindows") or {}
    rec = {"captured": _iso(a.end), "captured_ts": a.end, "job": a.id, "status": rate.get("status"),
           "seven_day": uw.get("seven_day") or ({"utilization": rate.get("utilization"), "resetsAt": rate.get("resetsAt")} if rate.get("rateLimitType") == "seven_day" else None),
           "five_hour": uw.get("five_hour") or ({"utilization": rate.get("utilization"), "resetsAt": rate.get("resetsAt")} if rate.get("rateLimitType") == "five_hour" else None),
           "is_using_overage": rate.get("isUsingOverage")}
    os.makedirs(cfg["home_dir"], exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".rl.", dir=cfg["home_dir"])
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(rec, fh)
    os.chmod(tmp, 0o600)
    os.replace(tmp, cfg["rate_file"])


def run_fields(cfg, a, ok):
    """The v0.3.0 fields of a headless run's row: run id, ds, runner, status, trigger_kind, started_at, claude_path."""
    # a usage-limited run keeps `launch_stalled` (the one status an older Talos also reads) and says why in `reason`, which the run object never carries
    status = "launch_stalled" if getattr(a, "launch_stalled", 0) else ("ok" if ok else ("timed_out" if a.timed_out else "failed"))
    if status == "failed" and getattr(a, "interrupted", ""):
        status = "session_ended"      # the one status every reader knows for a run that was cut off; the row's `reason` says by what
    claude = ""
    if not getattr(a, "command", 0) and getattr(a, "claude_bin", ""):
        p = shutil.which(a.claude_bin, path=run_path(cfg))
        claude = os.path.realpath(p) if p else ""
    return {"run_id": getattr(a, "run_id", "") or None, "ds": getattr(a, "ds", "") or None, "runner": "headless", "status": status,
            "trigger_kind": getattr(a, "trigger_kind", "") or ("event" if a.kind == "event" else "clock"),
            "started_at": C.aware_iso(datetime.datetime.fromtimestamp(a.start)), "claude_path": claude or None}


def record(cfg, a):
    try:
        raw_text = open(a.raw, encoding="utf-8", errors="replace").read()
    except OSError:
        raw_text = ""
    ps = empty_stream() if getattr(a, "command", 0) else parse_stream(a.raw)   # a command's output is never a Claude stream
    row = build_row(a, ps)
    if a.kind == "event" or getattr(a, "restricted", 0):
        ok = (a.rc == 0 and not a.timed_out and ps["result"] is not None and not ps["result"].get("is_error"))
        if ps["result"] is None and ps["parsed"] == 0 and a.rc == 0 and not a.timed_out:
            ok = True            # claude printed plain text (older CLI, or a stub): a clean exit is still a success
        if ok and all_denied(ps):
            ok = False           # every tool call was refused: the run "finished" but did nothing; a failure, not a done job
    else:
        ok = bool(a.marker_path) and os.path.exists(a.marker_path)
    a.usage_limited = None
    if not getattr(a, "command", 0) and (getattr(a, "launch_stalled", 0) or not ok):
        a.usage_limited = usage_limit_evidence(cfg, a, ps, raw_text)
        if a.usage_limited:
            a.launch_stalled = 1    # retain the status older readers know
    if getattr(a, "launch_stalled", 0):
        ok = False
    signed_out = False
    if not ok and not a.usage_limited and not getattr(a, "command", 0) and not getattr(a, "interrupted", ""):
        err = ""
        try:
            with open(a.err, encoding="utf-8", errors="replace") as fh:
                err = fh.read()
        except OSError:
            pass
        signed_out = login_failure(a, ps, raw_text, err)
    row["ok"] = bool(ok)
    row.update(run_fields(cfg, a, ok))
    hold_s, verdict = 0, None
    if signed_out:
        row["reason"] = "not_signed_in"
    if getattr(a, "interrupted", "") and not ok:
        row["reason"] = a.interrupted
    if a.usage_limited:
        hold_s = limit_hold_seconds(a.usage_limited, a.end)
        try:
            job = next((j for j in C.load_jobs(cfg) if isinstance(j, dict) and j.get("id") == a.id), None)
        except Exception:
            job = None
        verdict = retry_verdict(cfg, job or {}, getattr(a, "ds", ""), a.kind, hold_s, C.now())
        row["reason"] = "usage_limited"
        row["retry"] = verdict
        if a.kind != "event":
            try:
                if C.SLOT_RE.match(str(getattr(a, "ds", "") or "")):
                    open(C.limited_day_path(cfg, a.id, a.ds), "a").close()    # the day reads as limited, not missed, once its window closes
                C.write_limit_hold(cfg, a.id, time.time() + hold_s)   # before the claim goes: at no moment is the job free to start again
            except OSError as e:
                sys.stderr.write("runlog: could not write the usage-limit hold: %r\n" % e)
                hold_s = 0
    try:
        write_log(a, ps, raw_text)
    except Exception as e:
        sys.stderr.write("runlog: could not write log: %r\n" % e)
    try:
        os.makedirs(cfg["home_dir"], exist_ok=True)
        with open(cfg["runs_file"], "a", encoding="utf-8") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    except Exception as e:
        sys.stderr.write("runlog: could not append runs.jsonl: %r\n" % e)
    try:
        save_rate(cfg, a, ps["rate"])
    except Exception as e:
        sys.stderr.write("runlog: could not save rate limits: %r\n" % e)
    if a.usage_limited:
        print("usage_limited %d %s" % (hold_s, verdict))
    elif signed_out:
        print("not_signed_in")
    else:
        print("ok" if ok else "fail")


# --------------------------------------------------------------------------- reading (UI)
def read_rows(cfg, since_ts=None):
    rows = []
    try:
        with open(cfg["runs_file"], encoding="utf-8") as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if isinstance(r, dict) and r.get("job") and (since_ts is None or float(r.get("start_ts") or 0) >= since_ts):
                    rows.append(r)
    except OSError:
        pass
    return rows


def _tok(r):
    return {"input": r.get("input_tokens") or 0, "output": r.get("output_tokens") or 0, "cache_write": r.get("cache_creation_tokens") or 0,
            "cache_read": r.get("cache_read_tokens") or 0}


def _add(acc, r):
    t = _tok(r)
    for k, v in t.items():
        acc[k] = acc.get(k, 0) + v
    acc["cost"] = round(acc.get("cost", 0.0) + float(r.get("cost_usd") or 0.0), 6)
    acc["runs"] = acc.get("runs", 0) + 1
    acc["secs"] = acc.get("secs", 0) + int(r.get("duration_s") or 0)


def summarize(cfg, rows, now=None, days=14):
    """-> {days:[{date, jobs:{job:{cost,input,...}}, total:{...}}], jobs:{job:{last, week}}, order:[job...], rate:{...}|None}"""
    now = now or time.time()
    today = datetime.date.fromtimestamp(now)
    dates = [(today - datetime.timedelta(days=i)).isoformat() for i in range(days - 1, -1, -1)]
    by_day = {d: {"date": d, "jobs": {}, "total": {}} for d in dates}
    jobs = {}
    week_start = now - 7 * 86400
    for r in rows:
        ts = float(r.get("start_ts") or 0)
        d = datetime.date.fromtimestamp(ts).isoformat()
        j = r["job"]
        if d in by_day:
            _add(by_day[d]["jobs"].setdefault(j, {}), r)
            _add(by_day[d]["total"], r)
        e = jobs.setdefault(j, {"last": None, "week": {}})
        if ts >= week_start:
            _add(e["week"], r)
        if e["last"] is None or ts >= float(e["last"].get("start_ts") or 0):
            e["last"] = r
    order = sorted({j for d in by_day.values() for j in d["jobs"]}, key=lambda j: -sum(by_day[d]["jobs"].get(j, {}).get("cost", 0) for d in dates))
    rate = None
    try:
        with open(cfg["rate_file"], encoding="utf-8") as fh:
            rate = json.load(fh)
    except (OSError, ValueError):
        pass
    return {"days": [by_day[d] for d in dates], "jobs": jobs, "order": order, "rate": rate}


RUN_ID_RE = re.compile(r"^r_[0-9A-HJKMNP-TV-Z]{26}\Z")
DS_RE = re.compile(r"^\d{4}-\d{2}-\d{2}\Z")
FINISH_STATUSES = ("ok", "failed", "timed_out", "session_ended")
MAX_REPORT_BYTES = 256 * 1024
PROTECTED_DIRS = ("Desktop", "Documents", "Downloads", "Library/Mobile Documents", "Library/CloudStorage")
_B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


class RunError(Exception):
    """A request that is not valid: code is a chronos_write.WriteError code (bad_request, not_found, schedule_invalid, held)."""

    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code, self.message = code, message


def new_run_id():
    """r_<ULID>: 48 bits of milliseconds (the scheduler's clock) then 80 random bits, Crockford base32."""
    ms = int(C.localize(C.now()).timestamp() * 1000) if os.environ.get("CHRONOS_NOW") else int(time.time() * 1000)
    n = (ms << 80) | secrets.randbits(80)
    out = ""
    for _ in range(26):
        out = _B32[n & 31] + out
        n >>= 5
    return "r_" + out


def _read_json(path):
    try:
        with open(path, encoding="utf-8") as fh:
            d = json.load(fh)
        return d if isinstance(d, dict) else None
    except (OSError, ValueError):
        return None


def _write_json(path, obj, mode=0o600):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = "%s.tmp.%d" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, ensure_ascii=False)
        fh.write("\n")
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def _write_text(path, text):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = "%s.tmp.%d" % (path, os.getpid())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)          # 0600 whatever the caller's umask (a bridge runs with 022)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, path)


def _touch(path):
    os.close(os.open(path, os.O_WRONLY | os.O_CREAT, 0o600))


def run_report_path(cfg, jid, ds, run_id):
    """reports/<id>-<ds>-<run_id>.md. Both ids are validated by their regexes before any path is built; the run id is otherwise only a key."""
    return os.path.join(cfg["reports_dir"], "%s-%s-%s.md" % (jid, ds, run_id))


def _job(cfg, jid):
    if not C.ID_RE.match(jid or ""):
        raise RunError("bad_request", "bad job id")
    try:
        jobs = C.load_jobs(cfg)
    except Exception as e:
        raise RunError("registry_unreadable", "jobs file unreadable: %s" % e)
    job = next((j for j in jobs if isinstance(j, dict) and j.get("id") == jid), None)
    if job is None:
        raise RunError("not_found", "no such job")
    return job


def _aware_to_local(s):
    t = datetime.datetime.fromisoformat(s)
    return t.astimezone(C.zone_info()).replace(tzinfo=None) if t.tzinfo is not None else t


def read_owner(cfg, jid, ds):
    return _read_json(C.owner_path(cfg, jid, ds))


def owners(cfg, jid=None):
    """[(id, ds, owner dict)] for every claim owner file in the state dir."""
    out = []
    try:
        names = sorted(os.listdir(cfg["state_dir"]))
    except OSError:
        return out
    for n in names:
        m = re.match(r"^claim-([a-z0-9-]{2,40})-(\d{4}-\d{2}-\d{2}(?:T\d{4})?)\.owner\.json$", n)
        if not m or (jid and m.group(1) != jid):
            continue
        o = _read_json(os.path.join(cfg["state_dir"], n))
        if o is not None:
            out.append((m.group(1), m.group(2), o))
    return out


def write_owner(cfg, jid, ds, run_id, runner, at, manual=False, fire_at=None, bridge_instance="", trigger=None, extra=None):
    o = {"run_id": run_id, "id": jid, "ds": ds, "runner": runner, "claimed_at": C.aware_iso(at), "fire_at": fire_at,
         "manual": bool(manual), "bridge_instance": bridge_instance or ""}
    if trigger:
        o["trigger"] = trigger
    if extra:
        o.update(extra)
    _write_json(C.owner_path(cfg, jid, ds), o)


def _check_run_id(rid):
    if not isinstance(rid, str) or not RUN_ID_RE.match(rid):
        raise RunError("bad_request", "run_id must look like r_ followed by 26 characters of a ULID")


def _check_ds(ds, slot=False):
    """A run key -> its calendar date. `slot` (the job has `times`) also accepts YYYY-MM-DDTHHMM."""
    if not isinstance(ds, str) or not (C.SLOT_RE if slot else DS_RE).match(ds):
        raise RunError("bad_request", "ds must be YYYY-MM-DD%s" % (" or YYYY-MM-DDTHHMM" if slot else ""))
    try:
        if len(ds) > 10 and (int(ds[11:13]) > 23 or int(ds[13:15]) > 59):
            raise ValueError
        return datetime.date.fromisoformat(ds[:10])
    except ValueError:
        raise RunError("bad_request", "ds is not a date")


# --------------------------------------------------------------------------- claim
def claim_run(cfg, jid, req, at=None):
    """-> {"ok": true, "run_id", "ds"} or {"ok": false, "reason": already_done | running_elsewhere | not_due | window_passed | held | paused |
    failed_today}. The claim directory is the atomic part (mkdir); the owner file is written in the same call, tmp + rename."""
    at = at or C.now()
    if not isinstance(req, dict):
        raise RunError("bad_request", "claim takes a JSON object")
    job = _job(cfg, jid)
    rid = req.get("run_id")
    _check_run_id(rid)
    manual, again = req.get("manual") is True, req.get("again") is True
    runner = req.get("runner") or "session"
    if runner not in ("session", "headless"):
        raise RunError("bad_request", "runner must be session or headless")
    inst = req.get("bridge_instance") or ""
    if not isinstance(inst, str) or len(inst) > 80 or any(ord(c) < 32 for c in inst):
        raise RunError("bad_request", "bridge_instance must be a short plain string")
    fire_at = req.get("fire_at")
    if fire_at is not None and (not isinstance(fire_at, str) or len(fire_at) > 40):
        raise RunError("bad_request", "fire_at must be an RFC 3339 instant or null")
    if runner == "session" and (C.is_restricted(job) or C.is_command(job)):
        raise RunError("schedule_invalid", "a restricted or command job never runs in a live session")
    ds = req.get("ds")
    d = _check_ds(ds, C.is_times(job)) if ds is not None else None
    if ds is None:
        # Run now: the job's own date rule (a one-shot keeps its `once` date; a job with `times` gets an ad-hoc key, never a slot; just after
        # midnight a nightly job gets yesterday's date, never tonight's)
        ds = C.run_now_key(job, at, cfg, last_night=bool(manual))
        d = datetime.date.fromisoformat(ds[:10])
    if C.is_held(cfg, job):
        return {"ok": False, "reason": "held"}
    if not manual:
        if job.get("enabled") is not True or not C.clock_on(job):
            return {"ok": False, "reason": "not_due"}
        if job.get("once"):
            if C.parse_once(job["once"]).date() != d:
                return {"ok": False, "reason": "not_due"}
        elif C.is_times(job):
            f = dict(C.slots(job, d)).get(ds)             # only one of the job's own slots is claimable without `manual`
            if f is None:
                return {"ok": False, "reason": "not_due"}
        elif not C.is_due_day(job, d):
            return {"ok": False, "reason": "not_due"}
        if not C.is_times(job):
            f = C.fire_dt(job, d)
        if C.before_created(job, d, at, f):
            return {"ok": False, "reason": "not_due"}
        if not C.reached(f, at):
            return {"ok": False, "reason": "not_due"}
        if not C.window_open(f, at, job):
            return {"ok": False, "reason": "window_passed"}
        if C.is_times(job) and C.newer_slot_started(job, ds, at):
            return {"ok": False, "reason": "window_passed"}      # superseded: a later slot has started and covers this one
        if os.path.exists(cfg["pause_all"]) or C.is_paused(cfg, jid):
            return {"ok": False, "reason": "paused"}
    ran = os.path.exists(C.ran_path(cfg, jid, ds)) or (not manual and C.prior_form_done(cfg, job, ds))     # a time<->times switch the same day must not run it twice
    if ran and not (manual and again):
        return {"ok": False, "reason": "already_done"}
    if not manual and (os.path.exists(C.failed_path(cfg, jid, ds)) or os.path.exists(C.stalled_path(cfg, jid, ds))):
        return {"ok": False, "reason": "failed_today"}
    os.makedirs(cfg["state_dir"], exist_ok=True)
    cp = C.claim_path(cfg, jid, ds)
    with C.claim_lock(cfg, jid):
        if manual and C.run_now_blocked(cfg, jid, at):
            return {"ok": False, "reason": "running_elsewhere"}
        C.sweep_stale_claim(cfg, cp, at)
        C.sweep_dead_claims(cfg, jid)
        if C.other_run_live(cfg, job, ds, at, inst):
            return {"ok": False, "reason": "running_elsewhere"}
        try:
            os.mkdir(cp)
        except FileExistsError:
            return {"ok": False, "reason": "running_elsewhere"}
        # Recheck the terminal markers now that the claim is ours: a run that finished after the first check released its claim and left a marker.
        if not (manual and again) and (os.path.exists(C.ran_path(cfg, jid, ds)) or (not manual and C.prior_form_done(cfg, job, ds))):
            C.remove_claim(cp)
            return {"ok": False, "reason": "already_done"}
        if not manual and (os.path.exists(C.failed_path(cfg, jid, ds)) or os.path.exists(C.stalled_path(cfg, jid, ds))):
            C.remove_claim(cp)
            return {"ok": False, "reason": "failed_today"}
        if manual:                                   # under the claim: Run now clears the day's failure, stall and (with `again`) done marker
            for pth in (C.failed_path(cfg, jid, ds), C.stalled_path(cfg, jid, ds)) + ((C.ran_path(cfg, jid, ds),) if again else ()):
                try:
                    os.remove(pth)
                except FileNotFoundError:
                    pass
        try:
            write_owner(cfg, jid, ds, rid, runner, at, manual=manual, fire_at=fire_at, bridge_instance=inst, trigger="run_now" if manual else "clock",
                        extra={"once": _once_of(job, ds, at)})      # the schedule this claim ran under (finish disables only that one-shot)
        except Exception:
            C.remove_claim(cp)
            raise
    return {"ok": True, "run_id": rid, "ds": ds}


# --------------------------------------------------------------------------- runs.jsonl rows
def append_row(cfg, row):
    os.makedirs(cfg["home_dir"], mode=0o700, exist_ok=True)
    fd = os.open(cfg["runs_file"], os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    with os.fdopen(fd, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")


def run_rows(cfg, jid=None, run_id=None):
    out = []
    for r in read_rows(cfg):
        if r.get("run_id") and (jid is None or r.get("job") == jid) and (run_id is None or r.get("run_id") == run_id):
            out.append(r)
    return out


def closed_run(cfg, run_id):
    """The runs.jsonl row that closed this run id (a terminal status), or None."""
    for r in run_rows(cfg, run_id=run_id):
        if r.get("status") in FINISH_STATUSES + ("launch_stalled",):
            return r
    return None


def schedule_run(cfg, row, day_report=True):
    """A runs.jsonl row -> the ScheduleRun object the app shows."""
    jid, ds, rid = row.get("job"), row.get("ds"), row.get("run_id")
    has_report = row.get("has_report") is not False and (
        os.path.isfile(run_report_path(cfg, jid, ds, rid))
        or (day_report and os.path.isfile(C.report_path(cfg, jid, ds)))
    )
    out = {"run_id": rid, "ds": ds, "started_at": row.get("started_at"), "runner": row.get("runner") or "headless",
           "trigger": row.get("trigger_kind") or "clock", "status": row.get("status") or ("ok" if row.get("ok") else "failed")}
    if row.get("duration_s") is not None:
        try:
            out["duration_s"] = int(float(row["duration_s"]))
        except (ValueError, TypeError, OverflowError):
            pass                 # a non-numeric duration (hand edit, old writer) is left out, not fatal
    if row.get("runner") == "headless" and isinstance(row.get("cost_usd"), (int, float)):
        out["cost_usd"] = row["cost_usd"]
    out["has_report"] = has_report
    try:
        if row.get("start_ts") is not None and row.get("duration_s") is not None:
            out["ended_at"] = C.aware_iso(datetime.datetime.fromtimestamp(float(row["start_ts"]) + float(row["duration_s"])))
    except (ValueError, TypeError, OverflowError, OSError):
        pass
    if row.get("reason") == "usage_limited":
        out["summary"] = (LIMIT_PREFIX + " " + LIMIT_SUMMARY.get(row.get("retry"), LIMIT_SUMMARY["manual"]))[:280]
    if row.get("reason") == "not_signed_in":
        out["summary"] = SIGN_IN_SUMMARY[:280]
    if row.get("reason") in INTERRUPT_SUMMARY:
        out["summary"] = INTERRUPT_SUMMARY[row["reason"]]
    note = late_note(cfg, jid, ds, rid)
    if note:
        out["late_note"] = note[:280]
    return out


def late_note(cfg, jid, ds, rid):
    try:
        with open(os.path.join(cfg["reports_dir"], "%s-%s-%s.late.md" % (jid, ds, rid)), encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return None


# --------------------------------------------------------------------------- finish
def finish_run(cfg, jid, req, at=None):
    """-> {"ok": true} | {"ok": false, "reason": "not_owner" | "late"}. Owner check against the claim's sibling file, keyed on that claim's ds.
    Runs under the run-log lock: the bridge's timeout close and the agent's own finish can arrive together, and the first one wins (the
    second finds the run closed and becomes a late note), so one run never gets two result rows or both a done and a failed marker."""
    os.makedirs(cfg["home_dir"], mode=0o700, exist_ok=True)
    fd = os.open(os.path.join(cfg["home_dir"], "runlog.lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        return _finish_run(cfg, jid, req, at)
    finally:
        os.close(fd)                                          # closing releases the lock


def _finish_run(cfg, jid, req, at=None):
    at = at or C.now()
    if not isinstance(req, dict):
        raise RunError("bad_request", "finish takes a JSON object")
    _job(cfg, jid)
    rid, status, report = req.get("run_id"), req.get("status"), req.get("report", "")
    _check_run_id(rid)
    if status not in FINISH_STATUSES:
        raise RunError("bad_request", "status must be one of %s" % ", ".join(FINISH_STATUSES))
    if not isinstance(report, str) or len(report.encode("utf-8")) > MAX_REPORT_BYTES:
        raise RunError("bad_request", "report must be text of at most %d bytes" % MAX_REPORT_BYTES)
    closed = closed_run(cfg, rid)
    if closed is not None:                                   # an already-closed run: keep what was decided, save the words as a note
        if closed.get("job") == jid and C.SLOT_RE.match(str(closed.get("ds"))) and report:
            _write_text(os.path.join(cfg["reports_dir"], "%s-%s-%s.late.md" % (jid, closed["ds"], rid)), report)
        return {"ok": False, "reason": "late"}
    mine = next(((i, ds, o) for i, ds, o in owners(cfg, jid) if o.get("run_id") == rid and o.get("runner") == "session"), None)   # a headless run is never the bridge's to finish
    if mine is None:
        return {"ok": False, "reason": "not_owner"}
    _, ds, own = mine
    day_report = C.report_path(cfg, jid, ds)
    if os.path.isfile(day_report):
        stash_report(cfg, jid, ds, day_report, strict=True)
    if report:
        _write_text(run_report_path(cfg, jid, ds, rid), report)
        _write_text(day_report, report)
    else:
        # A previous finish may have written a file and failed before it could append the row.
        for path in (day_report, run_report_path(cfg, jid, ds, rid)):
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
    ok = status == "ok"
    os.makedirs(cfg["state_dir"], exist_ok=True)
    _touch(C.ran_path(cfg, jid, ds) if ok else C.failed_path(cfg, jid, ds))
    started = _aware_to_local(own["claimed_at"]) if own.get("claimed_at") else at
    start_ts = int(C.localize(started).timestamp())
    end_ts = int(C.localize(at).timestamp())
    append_row(cfg, {"job": jid, "kind": "schedule", "start": _iso(start_ts), "end": _iso(end_ts), "start_ts": start_ts,
                     "duration_s": max(0, end_ts - start_ts), "exit": 0 if ok else 1, "timed_out": status == "timed_out", "model": "(session)",
                     "model_flag": None, "input_tokens": 0, "output_tokens": 0, "cache_creation_tokens": 0, "cache_read_tokens": 0,
                     "cost_usd": None, "num_turns": None, "is_error": None, "usage_missing": True, "denials": 0, "trigger": None,
                     "session_id": None, "log": "", "ok": ok, "run_id": rid, "ds": ds, "runner": own.get("runner") or "session",
                     "started_at": own.get("claimed_at"), "status": status, "has_report": bool(report),
                     "trigger_kind": own.get("trigger") or "clock"})
    C.end_claim(cfg, jid, ds)
    if ok:
        C.disable_once(cfg, jid, **({"once": own["once"]} if "once" in own else {}))   # a finished one-shot switches itself off
        job = next((j for j in C.load_jobs(cfg) if isinstance(j, dict) and j.get("id") == jid), None)
        if job is not None:
            C.settle_run_now(cfg, job, ds, at, own)                # a Run now that worked settles the job's stalled slots
    return {"ok": True}


def stash_report(cfg, jid, ds, report_path, ehash="", strict=False):
    """A retry clears the per-day report so the new attempt starts with none. When that file is the only copy of the earlier attempt's report
    (its own per-run copy was never made), move it there instead, if it was written during that attempt. -> True when moved. Called before the
    new attempt's row exists."""
    if not (C.ID_RE.match(jid or "") and C.SLOT_RE.match(ds or "")) or not os.path.isfile(report_path):
        return False
    if os.path.dirname(os.path.realpath(report_path)) != os.path.realpath(cfg["reports_dir"]):
        return False
    rows = []
    for r in run_rows(cfg, jid):
        t = r.get("trigger")
        if r.get("ds") == ds and RUN_ID_RE.match(str(r.get("run_id") or "")) and (t.get("hash") if isinstance(t, dict) else None) == (ehash or None):
            rows.append(r)

    def started(r):
        try:
            return float(r.get("start_ts") or 0)
        except (TypeError, ValueError):
            return 0.0
    if not rows:
        return False
    last = max(rows, key=started)
    if last.get("has_report") is False:
        return False  # this run never wrote a report
    dest = run_report_path(cfg, jid, ds, last["run_id"])
    if os.path.exists(dest):
        return False
    # The file must be from that attempt's own time: a later attempt that was killed before it was recorded (it has no row) may have written
    # it, and filing it under the earlier attempt would show one attempt's words as another's. Anything outside the window is just removed.
    try:
        mtime = os.path.getmtime(report_path)
        dur = float(last.get("duration_s") or 0)
    except OSError:
        if strict:
            raise
        return False
    except (TypeError, ValueError):
        return False
    if not (started(last) - 5 <= mtime <= started(last) + dur + 60):
        return False
    try:
        os.replace(report_path, dest)
    except OSError:
        if strict:
            raise
        return False
    return True


def orphans(cfg, instance):
    """Session claims whose owner file names a bridge instance other than `instance` (N11)."""
    if not isinstance(instance, str) or not instance or len(instance) > 80:
        raise RunError("bad_request", "orphans needs --bridge-instance <id>")
    return {"orphans": [{"id": i, "ds": ds, "run_id": o.get("run_id"), "bridge_instance": o.get("bridge_instance") or ""} for i, ds, o in owners(cfg)
                        if o.get("runner") == "session" and (o.get("bridge_instance") or "") != instance and os.path.isdir(C.claim_path(cfg, i, ds))]}


# --------------------------------------------------------------------------- session-prompt and start
def session_prompt(cfg, jid):
    """The text a live session runs for this job: {guard, prompt, content_hash}. Refuses `held` itself, so a caller cannot be talked past it."""
    job = _job(cfg, jid)
    # Hash the very bytes handed out. A second read could pick up an edit between the approval check and delivery.
    pb = C._read_bytes(C.prompt_file(cfg, jid))
    gb = C._read_bytes(C.guard_file(cfg, jid)) if os.path.isfile(C.guard_file(cfg, jid)) else None
    content_hash = C.record_content_hash(job, pb, gb or b"")
    if cfg.get("approval_required") and (C.read_approved(cfg, jid) or {}).get("content_hash") != content_hash:
        raise RunError("held", "this job is on hold: its instructions differ from what was approved")
    if C.is_restricted(job) or C.is_command(job):
        raise RunError("schedule_invalid", "a restricted or command job never runs in a live session")
    if not os.path.isfile(C.prompt_file(cfg, jid)):
        raise RunError("schedule_invalid", "this job has no prompt.md")
    return {"guard": gb.decode("utf-8", "replace") if gb is not None else None,
            "prompt": pb.decode("utf-8", "replace"), "content_hash": content_hash}


def _refuse(code, message):
    return {"ok": False, "code": code, "message": message}


def _once_of(job, ds, at):
    """The one-shot a manual run of the key `ds` is: none when the job was moved to another day since, so that the run ends nothing but itself."""
    return C.once_id(job) if job.get("once") and C.date_key(job, at) == ds else None


def start_headless(cfg, jid, again=False, at=None, ds=None):
    """Run now, in the background: take the claim (manual), write the owner file, spawn bin/chronos-run.sh detached.
    `ds` (a date) runs that day of a plain job again, for a repair of its failed run: today's own run is not used up. None: `run_now_key`.
    -> {"ok": true, "run_id", "ds"} | {"ok": false, "code": already_running | headless_blocked | held | schedule_invalid, "message"}."""
    at = at or C.now()
    job = _job(cfg, jid)
    if C.is_held(cfg, job):
        return _refuse("held", "this job is on hold: its instructions differ from what was approved")
    if job.get("headless") is False:
        return _refuse("schedule_invalid", "this job runs in your live session only; it has no background run")
    if not C.is_command(job) and not os.path.isfile(C.prompt_file(cfg, jid)):
        return _refuse("schedule_invalid", "this job has no prompt.md, so there is nothing to run")
    try:
        C.check_restricted_field(job)
    except ValueError as e:
        return _refuse("schedule_invalid", str(e))
    if os.path.exists(cfg["blocked_file"]) and not C.is_command(job):
        return _refuse("headless_blocked", "background runs are off until the launch problem is fixed")
    if ds is None or C.is_times(job):
        ds = C.run_now_key(job, at, cfg)
    elif _check_ds(ds) > at.date() and not job.get("once"):
        return _refuse("schedule_invalid", "%s is still to come" % ds)
    if os.path.exists(C.ran_path(cfg, jid, ds)) and not again:
        return _refuse("schedule_invalid", "this job already ran for %s; start it again with again=true" % ds)
    os.makedirs(cfg["state_dir"], exist_ok=True)
    os.makedirs(cfg["logs_dir"], exist_ok=True)
    cp = C.claim_path(cfg, jid, ds)
    with C.claim_lock(cfg, jid):
        if C.run_now_blocked(cfg, jid, at):
            return _refuse("already_running", "this job is already running")
        C.sweep_stale_claim(cfg, cp, at)
        C.sweep_dead_claims(cfg, jid)
        if C.other_run_live(cfg, job, ds, at):
            return _refuse("already_running", "this job is already running")
        try:
            os.mkdir(cp)
        except FileExistsError:
            return _refuse("already_running", "this job is already running")
    for pth in (C.failed_path(cfg, jid, ds), C.stalled_path(cfg, jid, ds)) + ((C.ran_path(cfg, jid, ds),) if again else ()):
        try:
            os.remove(pth)
        except FileNotFoundError:
            pass
    rid = new_run_id()
    try:
        write_owner(cfg, jid, ds, rid, "headless", at, manual=True, trigger="run_now", extra={"once": _once_of(job, ds, at)})
        env = C.scrubbed_env(cfg, {"CHRONOS_RUN_ID": rid, "CHRONOS_TRIGGER": "run_now"})      # not the caller's tokens
        with open(os.path.join(cfg["logs_dir"], "chronos.log"), "a") as logf:
            logf.write("%s CLAIMED %s -> spawning run (api start)\n" % (time.strftime("%F %T"), jid))
            logf.flush()
            subprocess.Popen(["/bin/bash", os.path.join(C.ROOT_DIR, "bin", "chronos-run.sh"), jid, ds], stdin=subprocess.DEVNULL, stdout=logf,
                             stderr=subprocess.STDOUT, start_new_session=True, cwd=C.HOME, env=env)
    except Exception as e:
        C.remove_claim(cp)
        return _refuse("schedule_invalid", "could not start the run: %s" % e)
    return {"ok": True, "run_id": rid, "ds": ds}


# --------------------------------------------------------------------------- the launch-stall block
def read_block(cfg):
    return _read_json(cfg["blocked_file"])


def write_block(cfg, at, jid=None, ds=None, run_id=None, source="watchdog", tcc_suspected=False):
    """One continuous block keeps its first `since`, id, ds and run: a later stall or a failed Retry probe only updates the source and the macOS
    guess. (The owner is told once per block, and a block is told by its start.) A new block, after Retry cleared the old one, starts afresh."""
    old = read_block(cfg)
    if isinstance(old, dict) and old.get("reason") == "launch_stalled" and old.get("since"):
        jid, ds, run_id, since = old.get("id"), old.get("ds"), old.get("run_id"), old["since"]
    else:
        since = C.aware_iso(at)
    _write_json(cfg["blocked_file"], {"reason": "launch_stalled", "since": since, "id": jid, "ds": ds, "run_id": run_id,
                                      "source": source, "tcc_suspected": bool(tcc_suspected)})


def stall_run(cfg, jid, ds, run_id, event_hash="", at=None):
    """A launch stall: the `stalled-` marker (never `failed-`; not for an event run), headless.blocked, and the claim released."""
    at = at or C.now()
    if not C.ID_RE.match(jid or "") or not C.SLOT_RE.match(ds or ""):
        raise RunError("bad_request", "bad id or date")
    os.makedirs(cfg["state_dir"], exist_ok=True)
    if not event_hash:
        open(C.stalled_path(cfg, jid, ds), "a").close()
    # the block goes first, then the claim: at no moment is the claim gone with no block (a tick in the gap would start another headless run)
    write_block(cfg, at, jid, ds, run_id if RUN_ID_RE.match(run_id or "") else None, "watchdog")
    if event_hash:
        C.remove_claim(C.event_claim_path(cfg, jid, ds, event_hash))
    else:
        C.end_claim(cfg, jid, ds)            # moved to a later time today while it hung: the stall is the old time's, the new time waits for Retry only


def _pid_record(pid):
    """What an owner file says about the run script: its pid and what proves a later process with that pid is another one. A live owner is
    never swept."""
    return {"pid": int(pid), "pid_start": C.proc_start(pid), "pid_id": C.proc_identity(pid)}


def open_run(cfg, jid, ds, trigger="clock", event_hash="", at=None, pid=None):
    """The run script's first step: the run id (CHRONOS_RUN_ID when `start` minted one, else new) and, for a clock run, the owner file."""
    at = at or C.now()
    rid = os.environ.get("CHRONOS_RUN_ID") or ""
    if not RUN_ID_RE.match(rid):
        rid = new_run_id()
    if not event_hash and C.ID_RE.match(jid or "") and C.SLOT_RE.match(ds or ""):
        prev = read_owner(cfg, jid, ds)
        claimed = at
        if prev and prev.get("run_id") == rid and prev.get("claimed_at"):
            claimed = _aware_to_local(prev["claimed_at"])
        extra = _pid_record(pid) if pid else {}
        # the schedule this run started under, kept from the claim's owner file (api start) or read now (a tick's claim): the run's end
        # switches off only that one-shot, never a date the owner moved it to meanwhile
        if prev and "once" in prev:
            extra["once"] = prev["once"]
        else:
            try:
                j = next((x for x in C.load_jobs(cfg) if isinstance(x, dict) and x.get("id") == jid), None)
            except (ValueError, OSError):
                j = None
            if j is not None:
                # another day's date means the owner moved it between the claim and here: this run is not that one-shot's, so it ends none
                # (and so does, for a clock run, a time that has not come yet)
                once = j.get("once")
                mine = isinstance(once, str) and once[:10] == ds[:10] and (trigger != "clock" or C.fire_dt(j, None) <= at)
                extra["once"] = C.once_id(j) if mine else None
        write_owner(cfg, jid, ds, rid, "headless", claimed, manual=trigger == "run_now", trigger=trigger, extra=extra)
    elif event_hash and pid and C.ID_RE.match(jid or "") and C.SLOT_RE.match(ds or "") and C.EVENT_HASH_RE.match(event_hash):
        # a trigger (event) run: its claim is claim-<id>-<date>-<hash>, and its owner file next to it carries the run script's pid, so a live run
        # is known to be live and a dead one to be dead (the clock runs' owner files are what the readers above look at; this one has its own name)
        _write_json(C.event_claim_path(cfg, jid, ds, event_hash) + ".owner.json",
                    {"run_id": rid, "id": jid, "ds": ds, "runner": "headless", "claimed_at": C.aware_iso(at), "fire_at": None, "manual": False,
                     "bridge_instance": "", "trigger": trigger, "event_hash": event_hash, **_pid_record(pid)})
    return rid


# --------------------------------------------------------------------------- ending what runs (the agent moved to another Mac, or Talos was removed)
INTERRUPT_TERM_S = 5        # a job's own time to finish after TERM
INTERRUPT_DONE_S = 25       # a run whose job is over already writes down how it went: the script looks every 10 s, then records
INTERRUPT_YOUNG_S = 150     # an older claim without a pid has no run behind it: each step before the pid is killed after 60 s
INTERRUPT_START_S = 10      # a claim that was just taken: its run script writes its pid within a moment


def _processes():
    """{pid: (ppid, pgid, stat, command, start time)} of every process now; raises when ps cannot be read (nothing may be called ended then)."""
    r = subprocess.run(["/bin/ps", "-A", "-o", "pid=,ppid=,pgid=,stat=,lstart=,command="], capture_output=True, text=True, errors="replace", timeout=10,
                       check=True, env={"LC_ALL": "C", "TZ": "UTC0"})
    out = {}
    for line in r.stdout.splitlines():
        f = line.split(None, 9)         # the start time is five words
        if len(f) == 10:
            out[int(f[0])] = (int(f[1]), int(f[2]), f[3], f[9], " ".join(f[4:9]))
    return out


def _below(groups, procs):
    """{pid: start time} of a job: who is in its process groups, and all they started, whatever group that is in by now."""
    found, more = {}, {p for p, r in procs.items() if r[1] in groups}
    while more:
        found.update((p, procs[p][4]) for p in more)
        more = {p for p, r in procs.items() if r[0] in more} - set(found)
    return found


def _left(groups, below):
    """What of a job still runs: (its groups, its processes). A number with another start time is another process."""
    now_ = {p: r for p, r in _processes().items() if not r[2].startswith("Z")}
    return {r[1] for r in now_.values()} & set(groups), {p for p, at in below.items() if p in now_ and now_[p][4] == at}


def _signal(send, target, sig):
    try:
        send(target, sig)
    except OSError:
        pass                    # gone meanwhile


def _run_owner(cfg, name):
    """The owner file of the claim folder `name` (claim-<id>-<ds>[-<hash>]) when it is a background run's."""
    own = _read_json(os.path.join(cfg["state_dir"], name + ".owner.json"))
    return own if own and own.get("runner") == "headless" and C.ID_RE.match(str(own.get("id"))) and C.SLOT_RE.match(str(own.get("ds"))) else None


def _is_run_script(own, procs):
    """The recorded pid is still that very run script: the same process (its start time) and the same program."""
    pid, ident = own.get("pid"), own.get("pid_id")
    if type(pid) is not int or pid <= 1 or not ident or "chronos-run.sh" not in procs.get(pid, (0, 0, "", "", ""))[3]:
        return False
    return C.proc_identity(pid) == ident


def _record_interrupted(cfg, name, own, reason, locked=False):
    """What the ended run script would have written itself: its row and log, the day's marker, and the claim given back. `locked`: the caller
    holds the job's claim lock."""
    jid, ds, ehash = own["id"], own["ds"], own.get("event_hash") or ""
    raws = []
    rx = re.compile(r"^\.(%s-%s-\d{4}%s\.log)\.raw\Z" % (re.escape(jid), re.escape(ds), "-" + re.escape(ehash) if ehash else ""))
    for n in os.listdir(cfg["logs_dir"]) if os.path.isdir(cfg["logs_dir"]) else []:
        m = rx.match(n)
        if m:
            raws.append((os.path.getmtime(os.path.join(cfg["logs_dir"], n)), m.group(1)))
    log = os.path.join(cfg["logs_dir"], max(raws)[1] if raws else "%s-%s-%s%s.log" % (jid, ds, C.now().strftime("%H%M"), "-" + ehash if ehash else ""))
    hidden = os.path.join(cfg["logs_dir"], "." + os.path.basename(log))
    try:
        command = C.is_command(_job(cfg, jid))
    except RunError:
        command = False         # the job was deleted while it ran
    end = int(time.time())
    try:
        start = int(C.localize(_aware_to_local(own["claimed_at"])).timestamp())
    except (KeyError, TypeError, ValueError):
        start = end
    if reason == "crashed":     # it ended when it last wrote its status, not when that is noticed
        try:
            end = int(os.path.getmtime(os.path.join(cfg["state_dir"], "run-" + name[len("claim-"):] + ".json")))
        except OSError:
            end = start
    ran = C.ran_path(cfg, jid, ds)
    record(cfg, argparse.Namespace(
        raw=hidden + ".raw", log=log, err=hidden + ".err", id=jid, kind="event" if ehash else "schedule", start=start, end=max(start, end), rc=143, timed_out=0,
        model_flag="", ttype="", thash=ehash, marker_path=ran, command=int(command), run_id=own.get("run_id") or "", ds=ds,
        trigger_kind=own.get("trigger") or "", claude_bin="", launch_stalled=0, restricted=0, interrupted=reason))
    for p in (hidden + ".raw", hidden + ".err"):
        if os.path.exists(p):
            os.remove(p)
    if ehash:
        return C.remove_claim(os.path.join(cfg["state_dir"], name))
    if not os.path.exists(ran):
        _touch(C.failed_path(cfg, jid, ds))      # the day is over for the clock: only Run now starts it again
    C.end_claim(cfg, jid, ds, locked=locked)


def _tick_may_retry(cfg, job, ds, at):
    """True while the tick can still take the run key `ds` of this job by itself: that claim sweeps a dead one and starts the run again."""
    if job is None or job.get("enabled") is not True or job.get("headless") is False:
        return False
    d = C.fire_dt(job, None).date() if job.get("once") else datetime.date.fromisoformat(ds[:10])
    return any(k == ds and C.window_open(f, at, job) for k, f in C.slots(job, d))


def settle_dead_runs(cfg, at=None):
    """Every tick: a background clock run or Run now that died with its claim (the Mac crashed) and that no tick will start again is written down as
    interrupted and its claim given back, so the job does not read as running for good. A run that is alive, a session's run (the bridge ends
    those) and a day the tick can still start again are left alone. -> the claims it ended."""
    at = at or C.now()
    jobs = {j["id"]: j for j in C.load_jobs(cfg) if isinstance(j, dict) and isinstance(j.get("id"), str)}
    ended = []
    for name in sorted(os.listdir(cfg["state_dir"])) if os.path.isdir(cfg["state_dir"]) else []:
        m = re.match(r"^claim-([a-z0-9-]{2,40})-(\d{4}-\d{2}-\d{2}(?:T\d{4})?)\Z", name)
        cp = os.path.join(cfg["state_dir"], name)
        if not m or not os.path.isdir(cp) or C._session_claim(cp):
            continue
        jid, ds = m.groups()
        try:
            with C.claim_lock(cfg, jid):
                if not (C.claim_gone(cp) or C.claim_stale(cfg, cp, at)) or _tick_may_retry(cfg, jobs.get(jid), ds, at):
                    continue
                own = _run_owner(cfg, name)
                if own is None or os.path.exists(C.ran_path(cfg, jid, ds)) or closed_run(cfg, own.get("run_id")):
                    C._drop_claim(cfg, cp)          # nothing to write down: it never began, or how it went is known already
                else:
                    _record_interrupted(cfg, name, own, "crashed", locked=True)
            ended.append(name)
        except (OSError, ValueError) as e:
            sys.stderr.write("chronos: could not settle the ended run %s: %s\n" % (name, e))
    return ended


def interrupt_runs(cfg, reason):
    """Ends every background run that is going, and writes down why. Only what the scheduler started: the run script its owner file proves,
    the process group that script made for the job, and what the job started outside that group. The group gets TERM, all of it a few seconds,
    then KILL. A job that is over already is left to its script, which records how it went. -> the claims still there afterwards; [] when nothing runs any more."""
    os.makedirs(cfg["home_dir"], mode=0o700, exist_ok=True)
    fd = os.open(os.path.join(cfg["home_dir"], "interrupt.lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)          # the app and the bridge ask at the same moment: the second finds nothing left
        return _interrupt_runs(cfg, reason)
    finally:
        os.close(fd)


def _interrupt_runs(cfg, reason):
    t0 = time.monotonic()
    while True:
        waits, ended = [], []
        procs = _processes()
        for _jid, name in C.busy_claims(cfg):
            cp = os.path.join(cfg["state_dir"], name)
            own = _run_owner(cfg, name)
            if own is None or not own.get("pid"):
                # a session's run ends with the agent, and a claim that only holds a job is no run. One without a pid was just taken
                if not C._session_claim(cp) and C.held_claim(cp) is None and C.claim_age_s(cp) < INTERRUPT_YOUNG_S:
                    waits.append((name, INTERRUPT_START_S))
                continue
            if not _is_run_script(own, procs):
                waits.append((name, 0))
                continue
            script = own["pid"]
            _signal(os.kill, script, signal.SIGSTOP)            # it starts nothing and records nothing while its job is looked at
            over = True
            try:
                now_ = _processes()
                groups = [p for p, (pp, pg, st, _c, _at) in now_.items() if pp == script and pg == p and not st.startswith("Z")]
                status = _read_json(os.path.join(cfg["state_dir"], "run-" + name[len("claim-"):] + ".json")) or {}
                over = not groups and status.get("run_id") == own.get("run_id")       # it had started its job, and that has ended
                if not over and _is_run_script(own, now_):
                    _signal(os.kill, script, signal.SIGKILL)
                    ended.append((name, own, groups, _below(groups, now_)))      # listed now: nothing leads to the child of a parent that ended
                else:
                    waits.append((name, INTERRUPT_DONE_S))
            finally:
                _signal(os.kill, script, signal.SIGCONT)
        mine, below = {g for _n, _o, groups, _b in ended for g in groups}, {p: at for _n, _o, _g, b in ended for p, at in b.items()}
        for g in mine:
            _signal(os.killpg, g, signal.SIGTERM)
        until = time.monotonic() + INTERRUPT_TERM_S
        while mine and any(_left(mine, below)) and time.monotonic() < until:
            time.sleep(0.2)
        groups, pids = _left(mine, below) if mine else ((), ())
        for g in groups:
            _signal(os.killpg, g, signal.SIGKILL)
        for p in pids:
            _signal(os.kill, p, signal.SIGKILL)
        for name, own, _g, _b in ended:
            _record_interrupted(cfg, name, own, reason)
        if mine:
            time.sleep(0.2)
            stuck = sorted(name for name, _o, groups, b in ended if any(_left(groups, b)))
            if stuck:
                return stuck
        if not ended and all(time.monotonic() - t0 >= s for _n, s in waits):
            return sorted(n for n, _s in waits)
        time.sleep(0.5)


# --------------------------------------------------------------------------- health
def resolve_claude(cfg):
    """The real path of the claude binary a run would start (same PATH as bin/chronos-run.sh), or ''."""
    p = shutil.which(cfg["claude_bin"], path=run_path(cfg))
    return os.path.realpath(p) if p else ""


def run_path(cfg):
    home = os.path.expanduser("~")
    base = ":".join(["%s/.local/bin" % home, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])
    return ":".join(cfg["path"] + [base])


def _protected(path):
    real = os.path.realpath(path)
    home = os.path.realpath(os.path.expanduser("~"))
    return real.startswith("/Volumes/") or any(real == os.path.join(home, d) or real.startswith(os.path.join(home, d) + os.sep) for d in PROTECTED_DIRS)


def _last_good_claude_path(cfg):
    best = None
    for r in read_rows(cfg):
        if r.get("runner") == "headless" and r.get("ok") is True and r.get("claude_path"):
            best = r["claude_path"]
    return best


def tcc_suspected(cfg, block):
    if not block or block.get("reason") != "launch_stalled":
        return False
    if block.get("tcc_suspected") is True:
        return True
    if any(_protected(cfg[k]) for k in ("workspace", "jobs_file", "jobs_dir")):
        return True
    good, now_path = _last_good_claude_path(cfg), resolve_claude(cfg)
    return bool(good and now_path and os.path.realpath(good) != now_path)


def health(cfg, at=None):
    """Raw signals for the adapter's health(); codes only, the adapter owns the wording. Every issue is {code, schedule_id}."""
    at = at or C.now()
    try:
        jobs = [j for j in C.load_jobs(cfg) if isinstance(j, dict) and C.ID_RE.match(str(j.get("id", "")))]
    except Exception as e:
        raise RunError("registry_unreadable", "jobs file unreadable (%s): %s" % (cfg["jobs_file"], e))
    issues = []

    def add(code, sid=None):
        issues.append({"code": code, "schedule_id": sid})

    block = read_block(cfg)
    paused_all = os.path.exists(cfg["pause_all"])
    if paused_all:
        add("paused_all")
    days = [at.date() - datetime.timedelta(days=1), at.date()]
    stalled = []
    for j in jobs:
        for d in days:
            if any(os.path.exists(C.stalled_path(cfg, j["id"], k)) for k in C.marker_keys(j, d)):
                stalled.append(j["id"])
                break
    for sid in stalled:
        add("launch_stalled", sid)
    if block and block.get("reason") == "launch_stalled" and (block.get("id") not in stalled):
        add("launch_stalled", block.get("id") if C.ID_RE.match(str(block.get("id") or "")) else None)
    if block:
        add("headless_blocked")
    tcc = tcc_suspected(cfg, block)
    if tcc:
        add("tcc_suspected")
    limit = cfg["timeout_min"] + 5
    for jid, ds, own in owners(cfg):
        if os.path.isdir(C.claim_path(cfg, jid, ds)) and own.get("claimed_at"):
            try:
                if C.elapsed_s(at, own["claimed_at"]) > limit * 60:
                    add("run_hung", jid)
            except ValueError:
                pass
    for j in jobs:
        if C.job_runner(j) == "both":
            add("legacy_both_runner", j["id"])
        try:
            if C.is_held(cfg, j):
                add("held_jobs", j["id"])
            if paused_all or C.is_paused(cfg, j["id"]):
                continue            # nobody expected a paused job to run: its passed slots are not news
            if j.get("enabled") is True and C.clock_on(j) and C.is_times(j):
                # a missed slot is not news when the next one covers it: report only two missed slots in a row
                born = str(j.get("created") or "")[:10]
                past = [(f, C.slot_state(cfg, j, d, k, f, at)) for d in days for k, f in C.slots(j, d) if C.reached(f, at) and not (born and C.day_str(d) < born)]
                end = lambda f: C.window_end(f, j)
                if any(a[1] == "missed" and b[1] == "missed" and at - end(b[0]) <= datetime.timedelta(hours=24) for a, b in zip(past, past[1:])):
                    add("missed_recently", j["id"])
            elif j.get("enabled") is True and C.clock_on(j):
                born = str(j.get("created") or "")[:10]
                for d in ([C.once_dt(j).date()] if j.get("once") else days):
                    if born and not j.get("once") and C.day_str(d) < born:
                        continue            # a day before the job existed was never missed (day_state knows it of a one-shot, by the moment)
                    if C.day_state(cfg, j, d, at) == "missed" and at - C.window_end(C.fire_dt(j, d), j) <= datetime.timedelta(hours=24):
                        add("missed_recently", j["id"])
                        break
        except Exception:
            continue
    synced = any(_synced(cfg[k]) for k in ("jobs_file", "state_dir"))
    if synced:
        add("registry_synced_folder")
    bg = [j for j in jobs if j.get("enabled") is True and j.get("headless") is not False]
    return {
        "as_of": C.aware_iso(at), "tz": C.zone_name(), "session_runner": cfg["session_runner"], "paused_all": paused_all,
        "tick_age_s": C.beat_age_s(cfg["beat_file"], at), "session_beat_age_s": C.session_beat_age_s(cfg, at),
        "headless": "blocked" if block else ("ok" if bg else "unused"),
        "blocked": ({"since": block.get("since"), "id": block.get("id"), "ds": block.get("ds"), "run_id": block.get("run_id"),
                     "source": block.get("source")} if block else None),
        "tcc_suspected": tcc, "claude_path_changed": bool(_last_good_claude_path(cfg) and resolve_claude(cfg) and os.path.realpath(_last_good_claude_path(cfg)) != resolve_claude(cfg)),
        "registry_synced_folder": synced, "issues": issues,
    }


def _synced(path):
    real = os.path.realpath(path)
    home = os.path.realpath(os.path.expanduser("~"))
    return any(real.startswith(os.path.join(home, r) + os.sep) for r in ("Library/Mobile Documents", "Library/CloudStorage", "Dropbox"))


# --------------------------------------------------------------------------- probe (Retry background runs)
def stalled_in_window(cfg, at):
    out = []
    try:
        jobs = C.load_jobs(cfg)
    except Exception:
        return out
    for j in jobs:
        if not isinstance(j, dict) or not C.ID_RE.match(str(j.get("id", ""))) or not C.clock_on(j):
            continue
        try:
            if C.is_times(j):
                for d in (at.date() - datetime.timedelta(days=1), at.date()):
                    for k, f in C.slots(j, d):
                        if os.path.exists(C.stalled_path(cfg, j["id"], k)) and C.window_open(f, at, j):
                            out.append({"id": j["id"], "ds": k})
                continue
            ds_list = [C.day_str(C.parse_once(j["once"]).date())] if j.get("once") else [C.day_str(at.date() - datetime.timedelta(days=1)), C.day_str(at.date())]
            for ds in ds_list:
                if os.path.exists(C.stalled_path(cfg, j["id"], ds)) and C.window_open(C.fire_dt(j, datetime.date.fromisoformat(ds)), at, j):
                    out.append({"id": j["id"], "ds": ds})
        except Exception:
            continue
    return out


def probe(cfg, at=None):
    """Retry background runs. Clears headless.blocked, then runs `claude -p "Reply with the word OK." --max-turns 1` as a one-off launchd job
    (launchctl submit) in the workspace with CHRONOS_RUN=1: the same binary lookup, flags and plugin settings as a real run, and launchd's
    own environment, which is the whole point (a shell test proves nothing about launchd). OK keeps the block cleared; silence re-trips it.
    $CHRONOS_LAUNCHCTL replaces the launchctl binary, but only with CHRONOS_TEST_MODE=1 (the tests use a stand-in)."""
    at = at or C.now()
    launchctl = C.test_seam("CHRONOS_LAUNCHCTL") or "launchctl"
    if launchctl == "launchctl" and C.pretend_home():     # nothing is submitted, and a block that is there stays as it is
        return {"ok": False, "text": "Nothing was run: this HOME is not your own home folder. Run it as yourself with your own HOME.",
                "stalled_in_window": []}
    old = read_block(cfg) or {}
    os.makedirs(cfg["home_dir"], exist_ok=True)
    for n in os.listdir(cfg["home_dir"]):                       # scratch dirs of probes that were killed before they could clean up
        if n.startswith(".probe.") and time.time() - os.path.getmtime(os.path.join(cfg["home_dir"], n)) > 600:
            shutil.rmtree(os.path.join(cfg["home_dir"], n), ignore_errors=True)
    # The block stays until the probe SAYS ok. A caller that kills us at its own deadline (the bridge's is 15 s) must never leave headless
    # unblocked on an unanswered probe, so nothing is cleared up front.
    label = "io.github.chronos.probe." + secrets.token_hex(4)
    work = tempfile.mkdtemp(prefix=".probe.", dir=cfg["home_dir"])
    out_f, err_f = os.path.join(work, "out"), os.path.join(work, "err")
    settings = C.session_settings_json(cfg)
    # the job limits itself (probe_timeout_s + 5), so a probe whose caller was killed never leaves a one-off launchd job alive
    script = ('export PATH="$1"; L="$2"; cd "$3" || exit 1; shift 3; CHRONOS_RUN=1 "$@" & c=$!; '
              '( sleep "$L"; kill -9 $c 2>/dev/null ) & w=$!; wait $c; rc=$?; kill $w 2>/dev/null; exit $rc')
    cmd = ["/bin/bash", "-c", script, "chronos-probe", run_path(cfg), str(cfg["probe_timeout_s"] + 5), cfg["workspace"],
           cfg["claude_bin"], "-p"] + [str(a) for a in cfg["claude_args"]] + (["--settings", settings] if settings else []) + ["--max-turns", "1", "Reply with the word OK."]
    answered, text = False, ""
    try:
        r = subprocess.run([launchctl, "submit", "-l", label, "-o", out_f, "-e", err_f, "--"] + cmd, capture_output=True, text=True, timeout=30)
        if r.returncode != 0:
            text = "could not submit the test job (%s)" % ((r.stderr or r.stdout).strip()[:120] or "launchctl failed")
        else:
            end = time.time() + cfg["probe_timeout_s"]
            while time.time() < end:
                try:
                    with open(out_f, encoding="utf-8", errors="replace") as fh:
                        got = fh.read()
                except OSError:
                    got = ""
                if got.strip():
                    answered = re.search(r"\bOK\b", got) is not None
                    text = got.strip()[:200]
                    break
                time.sleep(0.2)
    except (OSError, subprocess.TimeoutExpired) as e:
        text = "could not run the test job: %s" % e
    finally:
        try:
            subprocess.run([launchctl, "remove", label], capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.TimeoutExpired):
            pass
        shutil.rmtree(work, ignore_errors=True)
    if answered:
        for gone in (cfg["blocked_file"], cfg["blocked_file"] + ".notified"):      # the block is over, so the next one is told afresh
            try:
                os.remove(gone)
            except FileNotFoundError:
                pass
        return {"ok": True, "text": "Background runs work.", "stalled_in_window": stalled_in_window(cfg, at)}
    write_block(cfg, at, old.get("id"), old.get("ds"), old.get("run_id"), "probe", tcc_suspected=True)
    return {"ok": False, "text": text or "Claude did not answer within %d s. macOS is probably waiting for permission." % cfg["probe_timeout_s"],
            "stalled_in_window": []}


# --------------------------------------------------------------------------- the tick's session-wait notification (S7.4)
TICK_INTERVAL_S = 300


def wait_notices(cfg, at=None, prev_beat=""):
    """Lines `id|ds|message` for session jobs that have waited session_wait_notify_min with no live session, once per (id, ds).
    Only under session_runner talos (the hook runner never writes the heartbeat, so a stale one would mean nothing). The marker
    `waitnotified-<id>-<ds>` is created before the line is printed, so a crash can lose a notice but never repeat one."""
    at = at or C.now()
    mins = cfg["session_wait_notify_min"]
    out = []
    if not mins or cfg["session_runner"] != "talos" or os.path.exists(cfg["pause_all"]):
        return out
    beat = C.session_beat_age_s(cfg, at)
    if beat is not None and beat <= 180:
        return out
    if prev_beat:                         # the first tick after a sleep runs before the bridge's first poll: its stale beat proves nothing
        try:
            pb = C.parse_beat(prev_beat)
            if (C.localize(at).astimezone(datetime.timezone.utc) - C.localize(pb).astimezone(datetime.timezone.utc)).total_seconds() > 2 * TICK_INTERVAL_S:
                return out
        except ValueError:
            pass
    try:
        jobs = C.load_jobs(cfg)
    except Exception:
        return out
    for j in jobs:
        try:
            if not C.session_eligible(cfg, j) or C.job_notify_mode(j) == "never" or C.is_paused(cfg, j["id"]) or C.is_held(cfg, j):
                continue
            days = [C.once_dt(j).date()] if j.get("once") else [at.date() - datetime.timedelta(days=1), at.date()]
            for d in days:
                if C.is_times(j):
                    cand = [(k, f) for k, f in C.slots(j, d) if C.slot_state(cfg, j, d, k, f, at) == "waiting"]
                else:
                    cand = [(C.date_key(j, at) if j.get("once") else C.day_str(d), C.fire_dt(j, d))] if C.day_state(cfg, j, d, at) == "waiting" else []
                if not cand:
                    continue
                ds, f = cand[0]
                if not C.reached(f, at, mins):
                    continue
                # a job with `times` is announced once per DATE (not per slot): the marker carries the date only
                marker = os.path.join(cfg["state_dir"], "waitnotified-%s-%s" % (j["id"], ds[:10] if C.is_times(j) else ds))
                try:
                    os.makedirs(cfg["state_dir"], exist_ok=True)
                    os.close(os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
                except FileExistsError:
                    continue
                end = C.window_end(f, j)
                name = re.sub(r"[|\r\n]+", " ", str(j.get("name") or j["id"]))
                out.append("%s|%s|%s is waiting for your agent session (due %s; runs if it's back before %s)." % (
                    j["id"], ds, name, C.fmt_clock(f.hour, f.minute), C.fmt_clock(end.hour, end.minute)))
        except Exception:
            continue
    return out


def add_record_arguments(sub):
    r = sub.add_parser("record")
    r.add_argument("--raw", required=True)
    r.add_argument("--log", required=True)
    r.add_argument("--err", default="")
    r.add_argument("--id", required=True)
    r.add_argument("--kind", choices=("schedule", "event"), default="schedule")
    r.add_argument("--start", type=int, required=True)
    r.add_argument("--end", type=int, required=True)
    r.add_argument("--rc", type=int, default=0)
    r.add_argument("--timed-out", dest="timed_out", type=int, default=0)
    r.add_argument("--model-flag", dest="model_flag", default="")
    r.add_argument("--ttype", default="")
    r.add_argument("--thash", default="")
    r.add_argument("--marker-path", dest="marker_path", default="")
    r.add_argument("--command", type=int, default=0)         # 1 = a command job (plain output, no usage)
    r.add_argument("--run-id", dest="run_id", default="")
    r.add_argument("--ds", default="")
    r.add_argument("--trigger-kind", dest="trigger_kind", default="")
    r.add_argument("--claude-bin", dest="claude_bin", default="")
    r.add_argument("--launch-stalled", dest="launch_stalled", type=int, default=0)
    r.add_argument("--restricted", type=int, default=0)      # 1 = a restricted clock run: judged like an event run (clean exit, no error result)
    return r


def main(argv, cfg=None):
    cfg = cfg or C.load_config()
    ap = argparse.ArgumentParser(prog="chronos record")
    sub = ap.add_subparsers(dest="cmd")
    add_record_arguments(sub)
    o = sub.add_parser("open")
    o.add_argument("--id", required=True)
    o.add_argument("--ds", required=True)
    o.add_argument("--trigger-kind", dest="trigger_kind", default="clock")
    o.add_argument("--hash", default="")
    o.add_argument("--pid", type=int, default=0)
    st = sub.add_parser("stall")
    st.add_argument("--id", required=True)
    st.add_argument("--ds", required=True)
    st.add_argument("--run-id", dest="run_id", default="")
    st.add_argument("--hash", default="")
    sr = sub.add_parser("stash-report")
    sr.add_argument("--id", required=True)
    sr.add_argument("--ds", required=True)
    sr.add_argument("--report", required=True)
    sr.add_argument("--hash", default="")
    it = sub.add_parser("interrupt")
    it.add_argument("--reason", required=True, choices=sorted(INTERRUPT_SUMMARY))
    wn = sub.add_parser("wait-notify")
    wn.add_argument("--prev-beat", dest="prev_beat", default="")
    a = ap.parse_args(argv)
    if a.cmd == "record":
        record(cfg, a)
        return 0
    if a.cmd == "open":
        print(open_run(cfg, a.id, a.ds, a.trigger_kind, a.hash, pid=a.pid or None))
        return 0
    if a.cmd == "interrupt":
        with contextlib.redirect_stdout(sys.stderr):
            left = interrupt_runs(cfg, a.reason)
        print("STILL RUNNING " + " ".join(left) if left else "NOTHING RUNS")      # Talos reads this line (launchd-off-all.ts)
        return 1 if left else 0
    if a.cmd == "stall":
        try:
            stall_run(cfg, a.id, a.ds, a.run_id, a.hash)
        except RunError as e:
            sys.stderr.write("%s\n" % e.message)
            return 1
        return 0
    if a.cmd == "stash-report":
        stash_report(cfg, a.id, a.ds, a.report, a.hash)
        return 0
    if a.cmd == "wait-notify":
        for line in wait_notices(cfg, prev_beat=a.prev_beat):
            print(line)
        return 0
    ap.print_help()
    return 2
