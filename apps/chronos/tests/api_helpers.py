"""Shared helpers for the Chronos 0.3 API tests (test_api_*.py). Python 3.9+, standard library only."""
import hashlib
import json
import os
import re
import http.client
import socket
import subprocess  # noqa: F401  (the test files take it from here)
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_chronos import Env, job, cli, signal_group, as_environment, load_program, C, CLI, TICK, HOOK, SERVER, ROOT  # noqa: E402,F401

RFC3339 = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$")
SHA = re.compile(r"^sha256:[0-9a-f]{64}$")
NY = "America/New_York"


def api(e, args, payload=None, now="2026-10-05T09:00", tz=NY, expect=0, stdin=None, **extra):
    """Run `chronos api <args>`; return (parsed stdout JSON or None, completed process)."""
    env = e.env(CHRONOS_NOW=now, **extra)
    if tz:
        env["TZ"] = tz
    else:
        env.pop("TZ", None)
    data = stdin if stdin is not None else (json.dumps(payload) if payload is not None else "")
    e.started = e.started or args[0] in ("start", "probe")               # these start a run in the background
    r = cli(["api"] + list(args), env, data)
    assert r.returncode == expect, "exit %s (wanted %s)\nstdout=%s\nstderr=%s" % (r.returncode, expect, r.stdout, r.stderr)
    try:
        out = json.loads(r.stdout)
    except ValueError:
        out = None
    return out, r


def walk(x, path=""):
    """Yield (path, leaf) for every leaf of a JSON tree."""
    if isinstance(x, dict):
        for k, v in x.items():
            for p in walk(v, "%s.%s" % (path, k)):
                yield p
    elif isinstance(x, list):
        for i, v in enumerate(x):
            for p in walk(v, "%s[%d]" % (path, i)):
                yield p
    else:
        yield path, x


def canon(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sha(b):
    return "sha256:" + hashlib.sha256(b).hexdigest()


def job_files(e, jid):
    cfg = e.cfg
    rec = next(j for j in json.load(open(cfg["jobs_file"])) if j["id"] == jid)
    p = os.path.join(cfg["jobs_dir"], jid, "prompt.md")
    g = os.path.join(cfg["jobs_dir"], jid, "guard.md")
    return rec, (open(p, "rb").read() if os.path.exists(p) else b""), (open(g, "rb").read() if os.path.exists(g) else b"")


def expected_etag(e, jid):
    rec, pb, gb = job_files(e, jid)
    rec = {k: v for k, v in rec.items() if k not in ("created", "updated")}
    return sha(canon(rec) + b"\0" + pb + b"\0" + gb)


def expected_content_hash(e, jid):
    rec, pb, gb = job_files(e, jid)
    sub = {"kind": rec.get("kind") or "claude", "command": rec.get("command"), "restricted": rec.get("restricted") is True,
           "allowed_tools": rec.get("allowed_tools"), "model": rec.get("model") or None,
           "in_session": rec.get("in_session") is True, "headless": rec.get("headless") is not False}
    return sha(canon(sub) + b"\0" + pb + b"\0" + gb)


def draft(jid="new-job", **kw):
    d = {"id": jid, "name": "New Job", "description": "a test job", "when": {"type": "weekdays", "time": "07:30"},
         "catchup_min": 180, "enabled": True, "runner": "session", "permissions": "full", "allowed_tools": [],
         "model": None, "notify": "failure", "prompt": "Do the thing.\n"}
    d.update(kw)
    return d


def create_change(jid="new-job", **kw):
    return {"op": "create", "draft": draft(jid, **kw)}


def validated(e, change, **kw):
    out, _ = api(e, ["validate"], change, **kw)
    return out


def apply_ok(e, change, **kw):
    """validate, then apply the NORMALIZED change with the etag validate promised. Returns apply's JSON."""
    v = validated(e, change, **kw)
    assert v["ok"] is True, v
    out, _ = api(e, ["apply"], {"change": v["normalized"], "expected_etag": v["expected_etag"]}, **kw)
    return out


def err(r):
    return json.loads(r.stdout)["error"]


def snap(e, **kw):
    out, _ = api(e, ["snapshot"], **kw)
    return out


def sched(e, jid, **kw):
    return next(s for s in snap(e, **kw)["schedules"] if s["id"] == jid)


# --------------------------------------------------------------------------- a throwaway web UI for the tests that need one
class UIServer(object):
    """ui/server.py's own handler against an Env, on a free port, served by a thread of this process; .req(method, path, body) ->
    (status, json-or-text). The server reads its settings once, as its module is loaded, so each one loads a fresh module."""

    def __init__(self, e):
        self.e = e
        e.started = True                                    # its Run now starts runs in the background
        self.was = dict(os.environ)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        os.environ.update(e.env(CHRONOS_UI_PORT=str(self.port)))
        ui = load_program("chronos_ui_server", SERVER)
        ui.TOKEN = self.token = ui.load_token()
        ui.Handler.log_message = lambda *_a: None
        self.httpd = ui.ThreadingHTTPServer(("127.0.0.1", self.port), ui.Handler)
        self.httpd.daemon_threads = True
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()

    def req(self, method, path, body=None, token=True, timeout=30):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        c.putrequest(method, path, skip_host=True)
        c.putheader("Host", "127.0.0.1:%d" % self.port)
        if token:
            c.putheader("X-Chronos-Token", self.token)
        data = json.dumps(body).encode() if body is not None else None
        if data is not None:
            c.putheader("Content-Type", "application/json")
            c.putheader("Content-Length", str(len(data)))
        c.endheaders(data)
        r = c.getresponse()
        raw = r.read().decode("utf-8", "replace")
        c.close()
        try:
            return r.status, json.loads(raw)
        except ValueError:
            return r.status, raw

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        os.environ.clear()
        os.environ.update(self.was)
