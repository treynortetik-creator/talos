"""
chronos_api: `chronos api <verb>`, the JSON interface other programs use to read and drive Chronos.
Python 3.9+, standard library only.

  Input   JSON on stdin (some verbs also take an id as an argument).
  Output  one JSON document on stdout. Exit 0 on success, 1 on error. Errors are
          {"error": {"code": "...", "message": "...", "fields": [{"path": "...", "message": "..."}]}}.
  Times   every instant is RFC 3339 with an offset (2026-07-15T09:00:00-04:00); `tz` is an IANA zone name.

Verbs: version, snapshot, detail <id>, validate, apply, pause, disable <id>, config set, due --for session,
session-beat, approved <id>, migrate, and the run verbs (claim, finish, start, session-prompt, health, probe, orphans).
`report <id> [--date <date_key>] [--run <run_id>]` reads one stored run report and writes nothing.
"""
import codecs
import datetime
import json
import os
import re
import stat
import sys

import chronoslib as C
import chronos_runlog as RL
import chronos_write as W

PREVIEW_CHARS = 400
DETAIL_PROMPT_MAX = 64 * 1024
DETAIL_GUARD_MAX = 16 * 1024
EDIT_PROMPT_MAX = W.MAX_API_PROMPT
TRIGGERS_MAX = 100              # most triggers `detail` lists; `triggers_count` still says how many there are
TRIGGER_TEXT_MAX = 4096        # a longer path or search is sent as unreadable, never cut
SYNC_FOLDERS = ("Library/Mobile Documents", "Library/CloudStorage", "Dropbox")


def _strip_controls(s):
    return "".join(ch for ch in s if ch in "\n\t" or ord(ch) >= 32 and ord(ch) != 127)


def _trim_bytes(b, limit):
    """(text of at most `limit` bytes, whether anything was left out)."""
    cut = len(b) > limit
    # decode with "replace" first: "ignore" would drop invalid bytes and leave the text far under the limit, so a reader who
    # tells a cut from a whole text by its length (the schedule card does, for an older Chronos's guard) would be told it is whole.
    # A character the cut splits is held back (final=False), not turned into a U+FFFD that is not in the file.
    text = codecs.getincrementaldecoder("utf-8")("replace").decode(b[:limit], not cut).encode("utf-8")
    # an invalid byte becomes three, so a file under the limit can still be over it as text
    return text[:limit].decode("utf-8", "ignore"), cut or len(text) > limit


def _last_run(cfg, jid, rows=None):
    """The latest finished day (from its ran-/failed-/stalled- marker), with the run's own fields when runs.jsonl has its row."""
    best = None
    try:
        names = os.listdir(cfg["state_dir"])
    except OSError:
        return None
    for n in names:
        for prefix, status in (("ran-", "ok"), ("failed-", "failed"), ("stalled-", "launch_stalled"), ("usagelimit-", "launch_stalled")):
            if n.startswith(prefix + jid + "-"):
                ds = n[len(prefix) + len(jid) + 1:]
                if C.SLOT_RE.match(ds) and (best is None or ds >= best[0]):
                    best = (ds, status)
    # Markers are pruned after the retention period, runs.jsonl is not: a day with a run row counts even once its marker is gone.
    all_rows = [r for r in (rows if rows is not None else RL.run_rows(cfg, jid)) if r.get("job") == jid]
    for r in all_rows:
        rds = r.get("ds")
        if isinstance(rds, str) and C.SLOT_RE.match(rds) and (best is None or rds > best[0]):
            best = (rds, r.get("status") or ("ok" if r.get("ok") else "failed"))
    if best is None:
        return None
    ds, status = best
    out = {"ds": ds, "status": status, "has_report": os.path.isfile(C.report_path(cfg, jid, ds))}
    mine = [r for r in all_rows if r.get("ds") == ds]
    if mine:
        out = RL.schedule_run(cfg, mine[-1])
    elif status == "launch_stalled" and os.path.isfile(C.limited_day_path(cfg, jid, ds)):
        # The hold marker can become visible just before the run row.
        out["summary"] = RL.LIMIT_PREFIX
    return out


DETAIL_RUNS_MAX = 20


def _recent_runs(cfg, jid, rows=None):
    """Newest first, at most DETAIL_RUNS_MAX: every run row of this job, plus a bare entry for a day that only has a
    failed-/stalled-/ran- marker (no run row)."""
    rows = [r for r in (rows if rows is not None else RL.run_rows(cfg, jid)) if r.get("job") == jid]
    out = []
    last = {r.get("ds"): r for r in rows}
    for r in rows:
        try:
            ts = float(r.get("start_ts") or 0)
        except (ValueError, TypeError):
            ts = 0.0             # a hand-edited or old row: keep it, sort it first within its day
        out.append((str(r.get("ds") or ""), ts, RL.schedule_run(cfg, r, last[r.get("ds")] is r)))
    seen = set(x[0] for x in out)
    try:
        names = os.listdir(cfg["state_dir"])
    except OSError:
        names = []
    for n in names:
        for prefix, status in (("ran-", "ok"), ("failed-", "failed"), ("stalled-", "launch_stalled"), ("usagelimit-", "launch_stalled")):
            if n.startswith(prefix + jid + "-"):
                ds = n[len(prefix) + len(jid) + 1:]
                if C.SLOT_RE.match(ds) and ds not in seen:
                    seen.add(ds)
                    out.append((ds, 0.0, {"run_id": None, "ds": ds, "started_at": None, "runner": None, "trigger": "clock", "status": status,
                                          "has_report": os.path.isfile(C.report_path(cfg, jid, ds))}))
    out.sort(key=lambda x: (x[0][:10], x[1], x[0]), reverse=True)     # day, then start time across date_key formats (day vs day+slot), then key
    return [x[2] for x in out[:DETAIL_RUNS_MAX]]


def _editable(cfg, job, runner, prompt_bytes):
    if C.is_command(job):
        return False, "Command jobs are edited at the Mac"
    if not C.clock_on(job):
        return False, "Runs on events only; edit it at the Mac"
    if runner is None:
        return False, "Has no way to run"
    if runner == "both":
        return False, "Session, with a background backup (set outside Talos)"
    if prompt_bytes > EDIT_PROMPT_MAX:
        return False, "Prompt is longer than the app can edit. Edit it at the Mac"
    return True, None


def describe(cfg, job, at, beat_age, rows=None):
    jid = job["id"]
    pb, gb = C._read_bytes(C.prompt_file(cfg, jid)), C._read_bytes(C.guard_file(cfg, jid))
    runner = C.job_runner(job)
    d, state = C.current_day(cfg, job, at)
    slot_ds, slot_f = None, None
    if C.is_times(job) and not job.get("once"):
        slot_ds, _d, slot_f, _st = C.current_slot(cfg, job, at)      # the slot the job is "at"; its key is the run key (ds)
    paused = C.is_paused(cfg, jid)
    held = state == "held"
    enabled = job.get("enabled") is True
    nf = C.next_fires(job, at, 1, cfg=cfg) if enabled else []
    fire_end = None
    if state in ("waiting", "running") and C.clock_on(job):
        try:
            fire_end = C.aware_iso(C.window_end(slot_f or C.fire_dt(job, d), job))
        except Exception:
            fire_end = None
    editable, why = _editable(cfg, job, runner, len(pb))
    try:
        when, when_text = C.when_obj(job), C.english(job)
    except Exception:
        when, when_text = {"type": "events"}, "Schedule unreadable"
        editable, why = False, "Schedule unreadable"
    etag, chash = C.record_etag(job, pb, gb), C.record_content_hash(job, pb, gb)
    rec = W.backfill_tools(cfg, job)
    beat_bucket = "stale" if beat_age is None or beat_age > 180 else "fresh"
    run_ds = slot_ds or (C.date_key(job, at) if job.get("once") and job.get("once_zone") else C.day_str(d))
    own = RL.read_owner(cfg, jid, run_ds) if state == "running" else None
    last = _last_run(cfg, jid, rows)
    state_rev = C.sha256_ref(C.canon([run_ds, state, (own or {}).get("run_id") or "", (last or {}).get("run_id") or "", paused, held, beat_bucket]))
    prompt_text = pb.decode("utf-8", "replace")
    out = {
        "id": jid, "name": job.get("name") or jid, "description": job.get("description") or "",
        "kind": "command" if C.is_command(job) else "claude",
        "when": when, "when_text": when_text, "catchup_min": C.window_minutes(job),
        "enabled": enabled, "paused": paused,
        "runner": runner or "headless", "permissions": C.job_permissions(job),
        "allowed_tools": list(job.get("allowed_tools") or []), "model": job.get("model") or None,
        "notify": C.job_notify_mode(job), "triggers_count": len(job.get("triggers") or []),
        "next_run": C.aware_iso(nf[0]) if nf else None, "today": state, "ds": run_ds, "date_key": C.date_key(job, at) if job.get("once") else run_ds, "window_ends": fire_end,
        "last_run": last,
        "prompt_preview": _strip_controls(prompt_text)[:PREVIEW_CHARS] if not C.is_command(job) else "",
        "prompt_bytes": len(pb), "editable": editable, "read_only_reason": why,
        "changed_outside": rec is None or rec["content_hash"] != chash,
        "etag": etag, "content_hash": chash, "state_rev": state_rev,
    }
    if job.get("meta") is not None:
        out["meta"] = C.check_meta(job["meta"])       # a hand-edited NaN would make the whole snapshot invalid JSON: that job gets an error row instead
    return out


def _under(path, rels):
    home = os.path.expanduser("~")
    return any(os.path.realpath(path).startswith(os.path.join(home, r)) for r in rels)


def _unsent(cfg, rows):
    """All recent handoffs, even if a later run has replaced last_run. No log or report text."""
    try:
        names = os.listdir(cfg["state_dir"])
    except OSError:
        return []
    pending = set()
    for name in names:
        if name.startswith("unsent-") and RL.RUN_ID_RE.fullmatch(name[7:]):
            try:
                if C.recent_notice(os.path.join(cfg["state_dir"], name)):
                    pending.add(name[7:])
            except OSError:
                pass
    if not pending:
        return []
    notices, limits = [], set()
    for r in rows:
        if r.get("runner") != "headless" or not isinstance(r.get("run_id"), str) or r["run_id"] not in pending:
            continue
        if not isinstance(r.get("job"), str) or not C.ID_RE.match(r["job"]):
            continue
        if r.get("reason") == "usage_limited":
            outcome = r.get("retry") if str(r.get("retry")) in RL.LIMIT_SUMMARY else "manual"
            told = (r["job"], r.get("ds"), outcome)
            if outcome == "retry" and told in limits:
                continue             # each try inside one window that meets the limit again says the same: once is enough
            limits.add(told)
        elif r.get("status") == "ok":
            outcome = "ok"
        else:
            continue
        notices.append({"id": r["job"], "run_id": r["run_id"], "outcome": outcome})
    return notices


def snapshot(cfg):
    at = C.now()
    try:
        jobs = C.load_jobs(cfg)
    except Exception as e:
        raise W.WriteError("registry_unreadable", "jobs file unreadable (%s): %s" % (cfg["jobs_file"], e))
    beat = C.session_beat_age_s(cfg, at)
    rows = RL.run_rows(cfg)
    out, misses = [], []
    unsent = _unsent(cfg, rows)
    for j in jobs:
        if isinstance(j, dict) and C.ID_RE.match(str(j.get("id", ""))):
            try:
                row, miss = describe(cfg, j, at, beat, rows), C.last_miss(cfg, j, at)
                out.append(row)
                if miss is not None:
                    misses.append({"id": j["id"], "ds": miss["ds"], "quiet": miss["quiet"]})
            except Exception as e:  # one broken record must not hide the others
                out.append({"id": j["id"], "error": str(e)})
    return {
        "api": C.API_VERSION, "chronos": C.VERSION, "as_of": C.aware_iso(at), "tz": C.zone_name(),
        "session_runner": cfg["session_runner"], "approval_required": cfg["approval_required"],
        "paused_all": os.path.exists(cfg["pause_all"]),
        "session_beat_age_s": beat, "tick_age_s": C.beat_age_s(cfg["beat_file"], at),
        "jobs_file": cfg["jobs_file"], "state_dir": cfg["state_dir"],
        "registry_synced_folder": _under(cfg["jobs_file"], SYNC_FOLDERS) or _under(cfg["state_dir"], SYNC_FOLDERS),
        # beside the rows, not in them: a reader from before this key ignores it here and would refuse the row
        "misses": misses,
        **({"unsent": unsent} if unsent else {}),
        "schedules": out,
    }


def _triggers(job):
    """The job's event triggers as the trigger pass will use them (`~` and `..` resolved, defaults filled in), for the card that approves
    them. One the pass would refuse, or one too long to send whole, is {"type": "unreadable"}: counted, never left out."""
    import chronos_triggers as TR
    raw = job.get("triggers")
    out = []
    for t in (raw if isinstance(raw, list) else [])[:TRIGGERS_MAX]:
        try:
            clean = TR.validate_trigger(t)
            if any(isinstance(v, str) and len(v) > TRIGGER_TEXT_MAX for v in clean.values()):
                raise ValueError("too long")
        except Exception:
            clean = {"type": "unreadable"}
        out.append(clean)
    return out


def detail(cfg, jid):
    job = next((j for j in C.load_jobs(cfg) if isinstance(j, dict) and j.get("id") == jid), None)
    if job is None:
        raise W.WriteError("not_found", "no such job")
    at = C.now()
    s = describe(cfg, job, at, C.session_beat_age_s(cfg, at))
    pb, gb = C._read_bytes(C.prompt_file(cfg, jid)), C._read_bytes(C.guard_file(cfg, jid))
    prompt, truncated = _trim_bytes(pb, DETAIL_PROMPT_MAX)
    guard, guard_cut = _trim_bytes(gb, DETAIL_GUARD_MAX) if os.path.isfile(C.guard_file(cfg, jid)) else (None, False)
    nf = [C.aware_iso(x) for x in C.next_fires(job, at, 3, cfg=cfg)] if job.get("enabled") is True else []
    out = {"schedule": s, "prompt": prompt, "prompt_truncated": truncated, "guard": guard, "next_runs": nf, "runs": _recent_runs(cfg, jid)}
    # Sent only when the guard was cut, or is as long as a cut one (a cut inside a character drops up to 3 bytes): a Talos bridge from
    # before this key refuses the whole answer when it sees it, so a job with an ordinary guard must not carry it.
    if guard is not None and (guard_cut or len(guard.encode("utf-8")) >= DETAIL_GUARD_MAX - 3):
        out["guard_truncated"] = guard_cut
    if job.get("triggers"):
        out["triggers"] = _triggers(job)       # the same record the content_hash above was made from
    return out


REPORT_MAX = 256 * 1024
_DATE_KEY = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{4})?\Z")
_RUN_ID = re.compile(r"r_[0-9A-HJKMNP-TV-Z]{26}\Z")


def _valid_date(v):
    if not isinstance(v, str) or not _DATE_KEY.match(v):
        return False
    try:
        datetime.date(int(v[:4]), int(v[5:7]), int(v[8:10]))
        if len(v) > 10 and (int(v[11:13]) > 23 or int(v[13:15]) > 59):
            return False
    except ValueError:
        return False
    return True


def _valid_run_id(v):
    return isinstance(v, str) and _RUN_ID.match(v) is not None


def _report_args(args, stdin):
    """-> (job id, date_key or None, run id or None); anything else is bad_request. With no arguments the same fields come as
    JSON on stdin ({"id": ..., "date": ..., "run": ...}), like `detail`."""
    usage = "usage: chronos api report <job id> [--date <date_key>] [--run <run_id>]"
    jid, ds, rid = None, None, None
    if not args:
        req = _read_stdin(stdin)
        if not isinstance(req, dict) or not set(req) <= {"id", "date", "run"}:
            raise W.WriteError("bad_request", usage)
        jid, ds, rid = req.get("id"), req.get("date"), req.get("run")
    else:
        i = 0
        while i < len(args):
            a = args[i]
            if a in ("--date", "--run"):
                if i + 1 >= len(args) or args[i + 1].startswith("--"):
                    raise W.WriteError("bad_request", "%s needs a value" % a)
                if (a == "--date" and ds is not None) or (a == "--run" and rid is not None):
                    raise W.WriteError("bad_request", "%s given more than once" % a)
                if a == "--date":
                    ds = args[i + 1]
                else:
                    rid = args[i + 1]
                i += 2
            elif a.startswith("--") or jid is not None:
                raise W.WriteError("bad_request", usage)
            else:
                jid = a
                i += 1
    if not isinstance(jid, str) or not C.ID_RE.match(jid):
        raise W.WriteError("bad_request", "report takes a job id")
    if ds is not None and not _valid_date(ds):
        raise W.WriteError("bad_request", "--date must be a real date like YYYY-MM-DD")
    if rid is not None and not _valid_run_id(rid):
        raise W.WriteError("bad_request", "--run must look like r_ followed by 26 characters of a ULID")
    return jid, ds, rid


def _read_capped(cfg, path):
    """-> (text, truncated) from a regular file that really lives inside the reports folder, or None when it is missing or unsafe
    (a symlink, or anything whose realpath leaves reports/). Reads at most REPORT_MAX + 1 bytes."""
    if not os.path.lexists(path):
        return None
    root = os.path.realpath(cfg["reports_dir"])
    if os.path.islink(path) or os.path.dirname(os.path.realpath(path)) != root:
        raise W.WriteError("not_found", "no report stored for that run")
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except OSError:
        raise W.WriteError("not_found", "no report stored for that run")
    with os.fdopen(fd, "rb") as fh:
        if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
            raise W.WriteError("not_found", "no report stored for that run")
        data = fh.read(REPORT_MAX + 1)
    truncated = len(data) > REPORT_MAX
    dec = codecs.getincrementaldecoder("utf-8")("replace")
    return dec.decode(data[:REPORT_MAX], final=not truncated), truncated      # a character cut at the cap is dropped, bad bytes become U+FFFD


def report(cfg, args, stdin=None):
    """The stored report of one run, read only. Which run: --run (its date_key comes from its row), else the latest run of --date,
    else the newest run. A run's own report file is preferred; the per-day copy is used when this run is the latest of its day."""
    jid, ds, rid = _report_args(args, stdin if stdin is not None else sys.stdin)
    if not any(isinstance(j, dict) and j.get("id") == jid for j in C.load_jobs(cfg)):
        raise W.WriteError("not_found", "no such job")
    # ids that come from the run log are validated exactly like --run before any path is built from them
    rows = [r for r in RL.run_rows(cfg, jid) if _valid_date(r.get("ds")) and _valid_run_id(r.get("run_id"))]
    rows.sort(key=lambda r: (str(r.get("ds"))[:10], float(r.get("start_ts") or 0), str(r.get("ds"))))
    row = None
    if rid is not None:
        row = next((r for r in reversed(rows) if r.get("run_id") == rid), None)
        if row is None:
            raise W.WriteError("not_found", "no such run")
        if ds is not None and row.get("ds") != ds:
            raise W.WriteError("not_found", "that run belongs to another date_key")
        ds = row["ds"]
    elif ds is not None:
        row = next((r for r in reversed(rows) if r.get("ds") == ds), None)
    else:
        newest = _recent_runs(cfg, jid, rows)
        if not newest:
            raise W.WriteError("not_found", "no runs for this job")
        ds = newest[0]["ds"]
        row = next((r for r in reversed(rows) if r.get("ds") == ds), None)
    latest = next((r for r in reversed(rows) if r.get("ds") == ds), None)
    if row is not None and row.get("has_report") is False:
        raise W.WriteError("not_found", "no report stored for that run")
    got = _read_capped(cfg, RL.run_report_path(cfg, jid, ds, row["run_id"])) if row is not None else None
    if got is None and (row is None or row is latest):
        got = _read_capped(cfg, C.report_path(cfg, jid, ds))
    if got is None:
        raise W.WriteError("not_found", "no report stored for that run")
    text, truncated = got
    run = RL.schedule_run(cfg, row, row is latest) if row is not None else {}
    out = {"job_id": jid, "date_key": ds, "run_id": row.get("run_id") if row else None, "status": run.get("status"),
           "runner": run.get("runner"), "started_at": run.get("started_at"), "ended_at": run.get("ended_at"),
           "report": text, "truncated": truncated}
    if row is not None:
        try:
            note = _read_capped(cfg, os.path.join(cfg["reports_dir"], "%s-%s-%s.late.md" % (jid, ds, row["run_id"])))
        except W.WriteError:
            note = None
        if note is not None and note[0].strip():
            out["late_note"] = note[0].strip()
            if note[1]:
                out["late_note_truncated"] = True
    return out


def run_result(cfg, args):
    """One run of a job, looked up by its id (not among the newest few): its fields as the app shows them (status, day, trigger) and its
    report text or None. For job memory, which takes a background run in once it is over. not_found for an unknown run."""
    if len(args) != 2 or not C.ID_RE.match(args[0] or "") or not _valid_run_id(args[1]):
        raise W.WriteError("bad_request", "usage: chronos api run-result <job id> <run id>")
    row = next((r for r in reversed(RL.run_rows(cfg, args[0])) if r.get("run_id") == args[1]), None)
    if row is None:
        raise W.WriteError("not_found", "no such run")
    try:
        text = report(cfg, [args[0], "--run", args[1]], "").get("report")
    except W.WriteError:
        text = None                      # a run that left no report is still a run
    newest = [r for r in RL.run_rows(cfg, args[0]) if r.get("ds") == row.get("ds")][-1]
    return {"run": RL.schedule_run(cfg, row, newest == row), "report": text}


def approved(cfg, jid):
    if not C.ID_RE.match(jid or ""):
        raise W.WriteError("bad_request", "bad job id")
    rec = C.read_approved(cfg, jid)
    job = next((j for j in C.load_jobs(cfg) if isinstance(j, dict) and j.get("id") == jid), None) if rec is not None and "allowed_tools" not in rec else None
    return W.backfill_tools(cfg, job, rec) if job is not None else rec


def _pause(cfg, req):
    scope = req.get("scope")
    paused = req.get("paused")
    if not isinstance(paused, bool):
        raise W.WriteError("bad_request", "paused must be true or false")
    if scope == "all":
        C.pause_all_by_owner(cfg) if paused else C.resume_all_by_owner(cfg)
        return {"ok": True, "scope": "all", "paused": os.path.exists(cfg["pause_all"]), "paused_all": os.path.exists(cfg["pause_all"])}
    jid = scope.get("id") if isinstance(scope, dict) else None
    if not isinstance(jid, str) or not C.ID_RE.match(jid):
        raise W.WriteError("bad_request", 'scope must be "all" or {"id": "<job id>"}')
    if not any(isinstance(j, dict) and j.get("id") == jid for j in C.load_jobs(cfg)):
        raise W.WriteError("not_found", "no such job")
    C.set_job_paused(cfg, jid, paused)
    return {"ok": True, "scope": jid, "paused": C.is_paused(cfg, jid), "paused_all": os.path.exists(cfg["pause_all"])}


def _parse_config_args(args, req):
    vals = {}
    if args and args[0] == "set":
        args = args[1:]
    if args:
        if len(args) % 2:
            raise W.WriteError("bad_request", "config set takes key value pairs")
        for k, v in zip(args[::2], args[1::2]):
            vals[k] = {"true": True, "false": False}.get(v, int(v) if v.isdigit() else v)
    vals.update(req or {})
    return vals


# --------------------------------------------------------------------------- migrate (interactive baseline for a 0.2 install)
def migrate(cfg, args, stdin, stderr):
    """The same steps `talos-app schedules adopt` runs: list, approve each unapproved job (y/N), offer to turn each `both` job
    into session-only (y/N), then switch to session_runner talos + approval_required only if no `both` job remains.
    Prompts go to stderr, answers come from stdin (end of input = N), the summary is JSON on stdout."""
    def ask(q):
        stderr.write(q + " [y/N] ")
        stderr.flush()
        line = stdin.readline()
        stderr.write("\n" if not line.endswith("\n") else "")
        return line.strip().lower() in ("y", "yes")

    jobs = C.load_jobs(cfg)
    summary = {"approved": [], "held": [], "converted": [], "switched": False, "blocking": []}
    stderr.write("Chronos jobs on this Mac:\n")
    for j in jobs:
        first = [l for l in C._read_bytes(C.prompt_file(cfg, j["id"])).decode("utf-8", "replace").splitlines()[:6]]
        guard = C._read_bytes(C.guard_file(cfg, j["id"])).decode("utf-8", "replace").splitlines()[:6]
        stderr.write("- %s (%s): runner=%s permissions=%s model=%s tools=%s %s\n    %s\n" % (
            j["id"], j.get("name") or j["id"], C.job_runner(j), C.job_permissions(j), j.get("model") or "default",
            ",".join(j.get("allowed_tools") or []) or "default", C.english(j) if C.clock_on(j) else "events", "\n    ".join(first)))
        if guard:
            stderr.write("    guard.md:\n    %s\n" % "\n    ".join(guard))
    for j in jobs:
        if not C.changed_outside(cfg, j):
            continue
        if ask('Approve "%s" as it is on disk now?' % (j.get("name") or j["id"])):
            W.approve_on_disk(cfg, j["id"], "migrate")
            summary["approved"].append(j["id"])
        else:
            summary["held"].append(j["id"])
    for j in C.load_jobs(cfg):
        if C.job_runner(j) != "both":
            continue
        if ask('Run "%s" in your live session only (no background backup)?' % (j.get("name") or j["id"])):
            old = j
            change = {"op": "update", "id": j["id"], "base_etag": C.job_etag(cfg, old), "set": {"runner": "session"}}
            was_approved = not C.changed_outside(cfg, old)
            with W.jobs_lock(cfg):
                jobs_now = C.load_jobs(cfg)
                normalized, plan = W.plan_change(cfg, change, jobs_now)
                W.execute(cfg, plan, jobs_now, "migrate") if was_approved else _convert_unapproved(cfg, plan, jobs_now)
            summary["converted"].append(j["id"])
    summary["blocking"] = W.both_jobs(cfg)
    if not summary["blocking"] and "--no-switch" not in args:
        try:
            W.set_config(cfg, {"session_runner": "talos", "approval_required": True})
            summary["switched"] = True
        except W.WriteError as e:
            summary["blocking"] = [f["path"] for f in e.fields]
    return summary


def _convert_unapproved(cfg, plan, jobs):
    """Convert a runner on a job the owner did NOT approve: write the change but leave it unapproved (so it stays held)."""
    W.write_jobs(cfg, [plan["new"] if j.get("id") == plan["id"] else j for j in jobs])


# --------------------------------------------------------------------------- run verbs (v0.3.0, WP-C2)
def _id_arg(args, stdin):
    jid = args[0] if args and not args[0].startswith("--") else None
    return jid


def _verb_claim(cfg, args, stdin):
    return RL.claim_run(cfg, _id_arg(args, stdin), _read_stdin(stdin))


def _verb_finish(cfg, args, stdin):
    return RL.finish_run(cfg, _id_arg(args, stdin), _read_stdin(stdin))


def _instance_arg(args):
    return args[args.index("--bridge-instance") + 1] if "--bridge-instance" in args and args.index("--bridge-instance") + 1 < len(args) else None


def _verb_orphans(cfg, args, stdin):
    return RL.orphans(cfg, _instance_arg(args))


def _verb_session_prompt(cfg, args, stdin):
    return RL.session_prompt(cfg, _id_arg(args, stdin))


def _verb_start(cfg, args, stdin):
    req = _read_stdin(stdin)
    req = req if isinstance(req, dict) else {}
    return RL.start_headless(cfg, _id_arg(args, stdin), again=req.get("again") is True, ds=req.get("ds"))


def _verb_health(cfg, args, stdin):
    return RL.health(cfg)


def _verb_probe(cfg, args, stdin):
    return RL.probe(cfg)


RUN_VERBS = {"claim": _verb_claim, "finish": _verb_finish, "orphans": _verb_orphans, "session-prompt": _verb_session_prompt,
             "start": _verb_start, "health": _verb_health, "probe": _verb_probe}


# --------------------------------------------------------------------------- dispatch
def _read_stdin(stdin):
    raw = stdin.read()
    if not raw.strip():
        return {}
    try:
        data = json.loads(raw)
    except ValueError:
        raise W.WriteError("bad_request", "stdin is not valid JSON")
    return data


def run(argv, cfg, stdin=None, stdout=None, stderr=None):
    stdin, stdout, stderr = stdin or sys.stdin, stdout or sys.stdout, stderr or sys.stderr
    try:
        out = dispatch(argv, cfg, stdin, stderr)
    except W.WriteError as e:
        stdout.write(json.dumps(e.as_json(), indent=2, ensure_ascii=False) + "\n")
        return 1
    except Exception as e:  # never a stack trace on stdout
        stdout.write(json.dumps({"error": {"code": "internal", "message": str(e), "fields": []}}) + "\n")
        return 1
    stdout.write(json.dumps(out, indent=2, ensure_ascii=False) + "\n")
    return 0


def dispatch(argv, cfg, stdin, stderr):
    verb = argv[0] if argv else ""
    args = argv[1:]
    if verb == "version":
        return {"api": C.API_VERSION, "chronos": C.VERSION, "session_runner": cfg["session_runner"], "approval_required": cfg["approval_required"],
                "features": list(C.FEATURES)}
    if verb == "snapshot":
        return snapshot(cfg)
    if verb == "open" and not args:
        import chronos_ui
        return chronos_ui.open_page(cfg)  # only success or failure goes back to Talos, never the link
    if verb == "detail":
        jid = args[0] if args else (_read_stdin(stdin).get("id"))
        return detail(cfg, jid)
    if verb == "validate":
        return W.validate_change(cfg, _read_stdin(stdin))
    if verb == "apply":
        req = _read_stdin(stdin)
        if not isinstance(req, dict) or "change" not in req:
            raise W.WriteError("bad_request", 'apply takes {"change": {...}, "expected_etag": "sha256:..."|null}')
        return W.apply_change(cfg, req["change"], req.get("expected_etag"))
    if verb == "pause":
        return _pause(cfg, _read_stdin(stdin))
    if verb == "disable":
        jid = args[0] if args else _read_stdin(stdin).get("id")
        if not isinstance(jid, str) or not C.ID_RE.match(jid):
            raise W.WriteError("bad_request", "disable takes a job id")
        return W.disable(cfg, jid)
    if verb == "config":
        if not args or args[0] != "set":
            raise W.WriteError("bad_request", "usage: chronos api config set <key> <value> [<key> <value> ...]")
        req = _read_stdin(stdin) if not args[1:] else {}
        return {"ok": True, "set": W.set_config(cfg, _parse_config_args(args, req))}
    if verb == "due":
        if args[:2] != ["--for", "session"]:
            raise W.WriteError("bad_request", "usage: chronos api due --for session [--bridge-instance <id>]")
        beat = C.write_session_beat(cfg)
        try:
            due = C.due_for_session(cfg, instance=_instance_arg(args))
        except (ValueError, OSError) as e:
            raise W.WriteError("registry_unreadable", "jobs file unreadable (%s): %s" % (cfg["jobs_file"], e))
        return {"due": due, "beat": beat}
    if verb == "session-beat":
        return {"ok": True, "beat": C.write_session_beat(cfg)}
    if verb == "approved":
        jid = args[0] if args else _read_stdin(stdin).get("id")
        return approved(cfg, jid)
    if verb == "migrate":
        return migrate(cfg, args, stdin, stderr)
    if verb == "report":
        return report(cfg, args, stdin)
    if verb == "run-result":
        return run_result(cfg, args)
    if verb == "memory-binding":
        if len(args) != 1 or not C.ID_RE.match(args[0] or ""):
            raise W.WriteError("bad_request", "usage: chronos api memory-binding <job id>")
        try:
            return {"sha256": C.memory_binding(cfg, args[0])}
        except ValueError:
            raise W.WriteError("not_found", "no such job")
    if verb in RUN_VERBS:
        try:
            return RUN_VERBS[verb](cfg, args, stdin)
        except RL.RunError as e:
            raise W.WriteError(e.code, e.message)
    raise W.WriteError("unknown_verb", "unknown api verb %r" % verb)
