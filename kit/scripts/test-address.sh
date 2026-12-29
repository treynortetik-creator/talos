#!/usr/bin/env bash
export PYTHONDONTWRITEBYTECODE=1
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
CORPUS="$KIT/../packages/protocol/fixtures/address-corpus.json"
[ -f "$CORPUS" ] || CORPUS=""
PASS=0; FAIL=0
RES="$(python3 -I - "$KIT/scripts" "$CORPUS" <<'PY'
import ftplib, http.server, json, os, socket, sys, threading, urllib.error, urllib.request

scripts, corpus_path = sys.argv[1], sys.argv[2]
sys.path.insert(0, scripts)
sys.dont_write_bytecode = True
PASS = FAIL = 0
# what the entry-point checks use when the corpus is not next to this kit
BUILT_IN = {
    "core": ["169.254.169.254", "127.0.0.1", "10.0.0.5", "192.168.1.1", "172.16.0.1", "100.64.0.1", "0.0.0.0", "::1",
             "::ffff:a9fe:a9fe", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::", "fec0::1", "fd00::1", "fe80::1"],
    "embedded": [], "alsoBlocked": ["169.254.170.2"], "rangeEdges": [], "notAnAddress": ["", "127.1", "example.com"],
    "public": ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"],
}
HAVE_CORPUS = bool(corpus_path)
corpus = json.load(open(corpus_path)) if HAVE_CORPUS else BUILT_IN
if not HAVE_CORPUS:
    print("skip address parity: the shared corpus (packages/protocol/fixtures/address-corpus.json) is not next to this kit; "
          "only a short built-in list is run")

def ok(msg):
    global PASS
    PASS += 1

def no(msg, detail=""):
    global FAIL
    FAIL += 1
    print("  FAIL %s" % msg)
    if detail:
        print("       %s" % str(detail)[:240])

def check(cond, msg, detail=""):
    ok(msg) if cond else no(msg, detail)

blocked = corpus["core"] + corpus["embedded"] + corpus["alsoBlocked"]
hostable = ["169.254.169.254", "::1"]
import _addr
def check_addresses():
    for a in blocked:
        check(_addr.is_blocked_address(a), "blocks %s" % a)
    for a in corpus["public"]:
        check(not _addr.is_blocked_address(a), "allows public %s" % a)
    for a in corpus["notAnAddress"]:
        check(_addr.is_blocked_address(a), "refuses text that is not exactly an address: %r" % a)
    for h in ["2130" + "706433", "0x7f.1", "0177.0.0.1", "127.1", "0", "", "127.0.0.1.", "[::1]", "localhost:80"]:
        check(_addr.is_blocked_host(h), "is_blocked_host refuses %r" % h)
    for e in corpus["rangeEdges"]:
        check(_addr.is_blocked_address(e["first"]) and _addr.is_blocked_address(e["last"]),
              "%s: first (%s) and last (%s) are blocked" % (e["range"], e["first"], e["last"]))
        for side in ("before", "after"):
            if e[side]:
                check(not _addr.is_blocked_address(e[side]), "%s: %s (%s) is allowed" % (e["range"], side, e[side]))
    # the named exception is loopback only, and only for the host the owner named
    ap = _addr.approved_addresses
    try:
        check(ap("127.0.0.1", ["127.0.0.1"], "127.0.0.1") == ["127.0.0.1"], "the named loopback host may reach loopback")
        check(ap("localhost", ["127.0.0.1", "::1"], "localhost") == ["127.0.0.1", "::1"], "localhost may reach its loopback addresses")
    except Exception as e:
        no("the named loopback host may reach loopback", e)
    for host, addrs, named, why in [
        ("127.0.0.1", ["127.0.0.1"], None, "loopback without the named exception"),
        ("example.com", ["127.0.0.1"], "127.0.0.1", "another host that resolves to loopback"),
        ("localhost", ["10.0.0.5"], "localhost", "the named host answering a private address"),
        ("localhost", ["127.0.0.1", "169.254.169.254"], "localhost", "one bad address among good ones"),
        ("example.com", [], None, "an empty answer"),
        ("example.com", ["93.184.216.34", "rebind"], None, "a non-address answer"),
    ]:
        try:
            ap(host, addrs, named)
            no("refuses %s" % why)
        except _addr.BlockedAddressError:
            ok("refuses %s" % why)

check_addresses()

# ---------------------------------------------------------------- 3. the two entry points, without a real connection
class Net:
    """Replaces name lookup and connecting. A name maps to the addresses a test chooses; every connection attempt is recorded
    and refused, except to the one local server this script started."""

    def __init__(self, server_port):
        self.names, self.attempts, self.server_port = {}, [], server_port
        self._gai, self._cc, self._ftp = socket.getaddrinfo, socket.create_connection, ftplib.FTP.connect

    def __enter__(self):
        def gai(host, port, *a, **k):
            if host in self.names:
                out = []
                for addr in self.names[host]:
                    fam = socket.AF_INET6 if ":" in addr else socket.AF_INET
                    out.append((fam, socket.SOCK_STREAM, 6, "", (addr, port or 0) if fam == socket.AF_INET else (addr, port or 0, 0, 0)))
                return out
            return self._gai(host, port, *a, **k)

        def cc(address, *a, **k):
            host, port = address
            if host in ("127.0.0.1", "localhost", "::1") and port == self.server_port:
                return self._cc(address, *a, **k)
            self.attempts.append(host)
            raise ConnectionRefusedError("no real connection in this test: %s" % host)

        def ftp(this, host="", *a, **k):
            self.attempts.append("ftp:" + str(host))
            raise ConnectionRefusedError("no real ftp connection in this test: %s" % host)

        socket.getaddrinfo, socket.create_connection, ftplib.FTP.connect = gai, cc, ftp
        return self

    def __exit__(self, *x):
        socket.getaddrinfo, socket.create_connection, ftplib.FTP.connect = self._gai, self._cc, self._ftp

class Redirector(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        where = self.server.next_location
        if where is None:
            body = b'{"ok": true}'
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(302)
        self.send_header("Location", where)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *a):
        pass

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Redirector)
server.next_location = None
server.daemon_threads = True
threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True).start()
PORT = server.server_address[1]
LOCAL = "http://127.0.0.1:%d/" % PORT
url_for = lambda a, path="x": ("https://[%s]/%s" if ":" in a else "https://%s/%s") % (a, path)
WILL_NOT = "will not contact"

import _update_common  # noqa: E402
import _update_fetch  # noqa: E402

os.environ["TALOS_UPDATE_NET_TIMEOUT"] = "3"

def update_fetch(source, name="latest.json"):
    try:
        return "ok", _update_fetch.fetch_bytes(source, name, 1 << 20)
    except _update_common.Stop as e:
        return "stop", str(e)
    except Exception as e:  # anything else is a bug in the fetch, not a refusal
        return "crash", "%s: %s" % (type(e).__name__, e)

# The owner can still use a local update server.
server.next_location = None
with Net(PORT) as net:
    out, text = update_fetch(LOCAL)
    check(out == "ok" and text == b'{"ok": true}', "update source: http on 127.0.0.1 still works", (out, text))
    out, text = update_fetch("http://example.com/")
    check(out == "stop" and "https" in text, "update source: plain http to another host is still refused for its scheme", (out, text))
import watcher  # noqa: E402

def ics_fetch(url):
    cfg = {"calendar": {"type": "ics", "url": url}}
    import datetime as dt
    lo, hi = dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc), dt.datetime(2027, 1, 1, tzinfo=dt.timezone.utc)
    try:
        watcher.fetch_calendar(cfg, lo, hi, dt.timezone.utc)
        return "ok", ""
    except watcher.SourceError as e:
        return "stop", str(e)
    except Exception as e:
        return "crash", "%s: %s" % (type(e).__name__, e)

for label, fetch, path in (("update", update_fetch, ""), ("calendar", ics_fetch, "cal.ics")):
    for addr in hostable:
        # Only an explicitly named loopback source may connect to loopback.
        cases = [("https://as.example.com/" + path, None),
                 (LOCAL + path, url_for(addr)),
                 (LOCAL + path, "https://as.example.com/y")]
        if addr != "::1":
            cases.append((url_for(addr, path), None))
        for source, redirect in cases:
            with Net(PORT) as net:
                net.names["as.example.com"] = [addr]
                server.next_location = redirect
                out, text = fetch(source)
                check(out == "stop" and WILL_NOT in text and not net.attempts,
                      "%s refused %s via %s" % (label, addr, redirect or source), (out, text, net.attempts))
    for target in ("ftp://169.254.169.254/", "file:///etc/passwd", "data:text/plain,x"):
        with Net(PORT) as net:
            server.next_location = target
            out, text = fetch(LOCAL + path)
            check(out == "stop" and not net.attempts, "%s redirect to %s" % (label, target), (out, text))
    server.next_location = None

# proxy settings (from the environment, and on a Mac from System Settings) are not used: a proxy hides where a request really goes
PROXY = "http://proxy.example.net:3128"
saved = {k: os.environ.get(k) for k in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "no_proxy", "NO_PROXY")}
for k in saved:
    os.environ.pop(k, None)
os.environ.update({"http_proxy": PROXY, "https_proxy": PROXY, "HTTP_PROXY": PROXY, "HTTPS_PROXY": PROXY})
try:
    for label, fetch, path in (("update", update_fetch, ""), ("calendar", ics_fetch, "cal.ics")):
        with Net(PORT) as net:
            net.names["as.example.com"] = ["93.184.216.34"]
            net.names["proxy.example.net"] = ["10.0.0.9"]
            out, text = fetch("https://as.example.com/" + path)
            check("proxy.example.net" not in net.attempts and "10.0.0.9" not in net.attempts, "%s: https goes to the checked address, never to a configured proxy" % label, (out, text, net.attempts))
            check(net.attempts == ["93.184.216.34"], "%s: the one connection attempted is to the checked address" % label, net.attempts)
finally:
    for k, v in saved.items():
        os.environ.pop(k, None)
        if v is not None:
            os.environ[k] = v

server.shutdown()
print("RESULT %d %d" % (PASS, FAIL))
PY
)"
printf '%s\n' "$RES" | grep -v '^RESULT'
read -r _ PASS FAIL <<<"$(printf '%s\n' "$RES" | grep '^RESULT' | tail -1)"
PASS="${PASS:-0}"; FAIL="${FAIL:-1}"
echo "  address: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
