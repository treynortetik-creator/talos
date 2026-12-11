#!/usr/bin/env python3
"""Speed and memory bench for the Nyx model service (TEI embed + rerank). Standard library only.

For every (model, cpu cap) it starts ONE container with docker compose, measures it, tears it down,
and prints one JSON line per measurement. Run it unchanged on Apple Silicon or x86 Linux: set
NYX_TEI_IMAGE to the digest for that machine (see env.example). Only one container runs at a time.

Text is public domain (Project Gutenberg books fetched once into .bench-cache/) or, if the fetch
fails or --synthetic is given, generated nonsense words. No private text is ever used.
"""
import argparse, json, os, random, re, statistics, subprocess, sys, time, urllib.request, urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
COMPOSE = os.path.join(HERE, "docker-compose.yml")
CACHE = os.path.join(HERE, ".bench-cache")
BOOKS = {  # Project Gutenberg ids: Pride and Prejudice, Moby Dick, Frankenstein, Dracula
    1342: "pride", 2701: "moby", 84: "frankenstein", 345: "dracula"}

DEFAULT_EMBED = ["BAAI/bge-base-en-v1.5@a5beb1e3e68b9ab74eb54cfd186867f64f240e1a"]
DEFAULT_RERANK = [
    "BAAI/bge-reranker-base@2cfc18c9415c912f9d8155881c133215df768a70",
    "Alibaba-NLP/gte-reranker-modernbert-base@f7481e6055501a30fb19d090657df9ec1f79ab2c",
    "cross-encoder/ms-marco-MiniLM-L6-v2@233902d25c440f23af6f7d6e94d2946bac0bee0a",
]


PRIMED = set()


def emit(**kv):
    print(json.dumps(kv, separators=(",", ":"), sort_keys=True), flush=True)


def pct(xs, p):  # nearest-rank percentile
    s = sorted(xs)
    return s[min(len(s) - 1, max(0, int(round(p / 100 * len(s) + 0.5)) - 1))]


def lat_stats(ms):
    return {"n": len(ms), "p50_ms": round(pct(ms, 50), 1), "p95_ms": round(pct(ms, 95), 1),
            "mean_ms": round(statistics.mean(ms), 1)}


# ---------- text ----------
def fetch_book(bid):
    d = "/".join(str(bid)[:-1]) or "0"
    urls = [f"https://www.gutenberg.org/cache/epub/{bid}/pg{bid}.txt",
            f"https://gutenberg.pglaf.org/{d}/{bid}/{bid}-0.txt",
            f"https://gutenberg.pglaf.org/{d}/{bid}/{bid}.txt"]
    last = None
    for url in urls:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "nyx-model-bench"})
            with urllib.request.urlopen(req, timeout=60) as r:
                body = r.read()
            if b"START OF" in body[:20000]:
                return body
        except (urllib.error.URLError, OSError) as e:
            last = e
    raise OSError(f"could not fetch book {bid}: {last}")


def words_from_books(want_words):
    os.makedirs(CACHE, exist_ok=True)
    words = []
    for bid, name in BOOKS.items():
        path = os.path.join(CACHE, f"{name}.txt")
        if not os.path.exists(path):
            open(path, "wb").write(fetch_book(bid))
        t = open(path, encoding="utf-8", errors="replace").read()
        a = re.search(r"\*\*\* START OF.*?\*\*\*", t)
        b = re.search(r"\*\*\* END OF", t)
        t = t[a.end() if a else 0: b.start() if b else len(t)]
        words += t.split()
        if len(words) >= want_words:
            break
    return words


def synthetic_words(n, rng):
    vocab = ["".join(rng.choice("abcdefghijklmnoprstuvw") for _ in range(rng.randint(2, 9))) for _ in range(4000)]
    return [rng.choice(vocab) for _ in range(n)]


def make_corpus(pages, synthetic, rng):
    need = pages * 300 + 5000
    source = "synthetic"
    words = None
    if not synthetic:
        try:
            words = words_from_books(need)
            source = "gutenberg"
        except (urllib.error.URLError, OSError) as e:
            print(f"# corpus fetch failed ({e}); using synthetic text", file=sys.stderr)
    if words is None or len(words) < need:
        words = synthetic_words(need, rng)
        source = "synthetic"
    chunks = [" ".join(words[i:i + 300]) for i in range(0, pages * 300, 300)]
    # Short "questions": 8 to 14 consecutive words from somewhere in the text.
    queries = []
    for _ in range(200):
        i = rng.randrange(0, len(words) - 20)
        queries.append(" ".join(words[i:i + rng.randint(8, 14)]))
    return chunks, queries, source


# ---------- docker ----------
def sh(args, env=None, check=True, timeout=600):
    p = subprocess.run(args, env=env, capture_output=True, text=True, timeout=timeout)
    if check and p.returncode != 0:
        raise RuntimeError(f"{' '.join(args)} -> {p.returncode}: {p.stderr.strip()[-600:]}")
    return p


def compose_env(role, model, rev, cpus, port, batch_tokens):
    e = dict(os.environ)
    e["NYX_CPUS"] = str(cpus)
    e["NYX_MAX_BATCH_TOKENS"] = str(batch_tokens)
    if role == "embed":
        e.update(NYX_EMBED_MODEL=model, NYX_EMBED_REVISION=rev, NYX_EMBED_PORT=str(port))
    else:
        e.update(NYX_RERANK_MODEL=model, NYX_RERANK_REVISION=rev, NYX_RERANK_PORT=str(port))
    return e


def http_json(url, body=None, timeout=300):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"null")


def rss_mb(cid):
    """Resident set of the server process (PID 1 in the container), from /proc, plus cgroup usage."""
    out = {}
    p = sh(["docker", "exec", cid, "sh", "-c", "grep -E '^(VmRSS|VmHWM)' /proc/1/status"], check=False)
    for line in p.stdout.splitlines():
        k, v = line.split(":")
        out["rss_mb" if k == "VmRSS" else "rss_peak_mb"] = round(int(v.split()[0]) / 1024, 0)
    s = sh(["docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", cid], check=False).stdout.split("/")[0].strip()
    m = re.match(r"([\d.]+)\s*([KMG]i?)B", s)
    if m:
        out["cgroup_mb"] = round(float(m.group(1)) * {"K": 1 / 1024, "M": 1, "G": 1024}[m.group(2)[0]], 0)
    return out


def run_one(role, spec, cpus, args, chunks, queries, meta):
    model, _, rev = spec.partition("@")
    port = args.port
    env = compose_env(role, model, rev, cpus, port, args.batch_tokens)
    project = f"nyxbench-{role}"
    base = ["docker", "compose", "-f", COMPOSE, "-p", project]
    sh(base + ["down", "--remove-orphans"], env=env, check=False)  # keep the cache volume between runs
    if (role, spec) not in PRIMED:  # first start downloads weights; time it apart from the measured cold starts
        PRIMED.add((role, spec))
        t = time.monotonic()
        sh(base + ["up", "-d", role], env=env)
        cid0 = sh(base + ["ps", "-q", role], env=env).stdout.strip()
        ok0 = False
        while time.monotonic() - t < args.ready_timeout:
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2).read()
                ok0 = True
                break
            except Exception:
                if sh(["docker", "inspect", "-f", "{{.State.Running}}", cid0], check=False).stdout.strip() != "true":
                    break
                time.sleep(0.2)
        emit(measure="first_start_with_download", ok=ok0, seconds=round(time.monotonic() - t, 1),
             role=role, model=model, revision=rev, cpus=cpus, **meta)
        sh(base + ["down", "--remove-orphans"], env=env, check=False)
    common = dict(role=role, model=model, revision=rev, cpus=cpus, **meta)
    t0 = time.monotonic()
    try:
        sh(base + ["up", "-d", role], env=env)
        cid = sh(base + ["ps", "-q", role], env=env).stdout.strip()
        base_url = f"http://127.0.0.1:{port}"
        deadline = t0 + args.ready_timeout
        ready = False
        while time.monotonic() < deadline:
            try:
                urllib.request.urlopen(base_url + "/health", timeout=2).read()
                ready = True
                break
            except Exception:
                if sh(["docker", "inspect", "-f", "{{.State.Running}}", cid], check=False).stdout.strip() != "true":
                    break
                time.sleep(0.1)
        start_s = time.monotonic() - t0
        if not ready:
            tail = sh(["docker", "logs", "--tail", "6", cid], check=False)
            emit(measure="start", ok=False, seconds=round(start_s, 1),
                 error=re.sub(r"\x1b\[[0-9;]*m", "", (tail.stdout + tail.stderr)[-400:]), **common)
            return
        emit(measure="cold_start", ok=True, seconds=round(start_s, 1), note="container create to /health 200, weights already on the cache volume", **common)
        info = http_json(base_url + "/info")
        emit(measure="memory_after_load", ok=True, **rss_mb(cid), **common)

        if role == "embed":
            for q in queries[:5]:  # warm
                http_json(base_url + "/embed", {"inputs": q})
            ms = []
            for q in queries[: args.queries]:
                t = time.perf_counter()
                http_json(base_url + "/embed", {"inputs": q})
                ms.append((time.perf_counter() - t) * 1000)
            emit(measure="query_embed", ok=True, **lat_stats(ms), **common)
            batch = args.client_batch
            t = time.perf_counter()
            dims = 0
            for i in range(0, len(chunks), batch):
                v = http_json(base_url + "/embed", {"inputs": chunks[i:i + batch]})
                dims = len(v[0])
            dt = time.perf_counter() - t
            emit(measure="embed_pages", ok=True, pages=len(chunks), words_per_page=300, seconds=round(dt, 1),
                 pages_per_s=round(len(chunks) / dt, 2), dims=dims, client_batch=batch, **common)
        else:
            rng = random.Random(7)
            def one():
                q = rng.choice(queries)
                cands = rng.sample(chunks, 15)
                t = time.perf_counter()
                r = http_json(base_url + "/rerank", {"query": q, "texts": cands})
                if len(r) != 15:
                    raise RuntimeError("rerank returned %d scores" % len(r))
                return (time.perf_counter() - t) * 1000
            for _ in range(2):
                one()
            ms = [one() for _ in range(args.rerank_runs)]
            emit(measure="rerank_15", ok=True, candidates=15, words_per_candidate=300, **lat_stats(ms), **common)
        emit(measure="memory_after_bench", ok=True, **rss_mb(cid), **common)
        emit(measure="server_info", ok=True, max_input_length=info.get("max_input_length"),
             version=info.get("version"), model_sha=info.get("model_sha"), **common)
    finally:
        sh(base + ["down", "--remove-orphans"], env=env, check=False)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--roles", default="embed,rerank")
    ap.add_argument("--cpus", default="1,2", help="comma list of container CPU caps")
    ap.add_argument("--embed", action="append", help="model@revision (repeatable)")
    ap.add_argument("--rerank", action="append", help="model@revision (repeatable)")
    ap.add_argument("--queries", type=int, default=50)
    ap.add_argument("--rerank-runs", type=int, default=50)
    ap.add_argument("--pages", type=int, default=1000)
    ap.add_argument("--client-batch", type=int, default=32)
    ap.add_argument("--batch-tokens", type=int, default=2048)
    ap.add_argument("--port", type=int, default=18081)
    ap.add_argument("--ready-timeout", type=int, default=600)
    ap.add_argument("--synthetic", action="store_true", help="skip the book download")
    ap.add_argument("--seed", type=int, default=1)
    args = ap.parse_args()
    if not os.environ.get("NYX_TEI_IMAGE"):
        sys.exit("set NYX_TEI_IMAGE to the TEI image for this machine (see env.example)")
    rng = random.Random(args.seed)
    chunks, queries, source = make_corpus(args.pages, args.synthetic, rng)
    arch = sh(["docker", "info", "--format", "{{.Architecture}}"]).stdout.strip()
    ncpu = sh(["docker", "info", "--format", "{{.NCPU}}"]).stdout.strip()
    meta = dict(image=os.environ["NYX_TEI_IMAGE"].split("/")[-1], docker_arch=arch,
                batch_tokens=args.batch_tokens)
    emit(measure="env", corpus=source, pages=len(chunks), docker_ncpu=int(ncpu), **meta)
    roles = args.roles.split(",")
    for cpus in [int(c) for c in args.cpus.split(",")]:
        for role in roles:
            for spec in (args.embed or DEFAULT_EMBED) if role == "embed" else (args.rerank or DEFAULT_RERANK):
                run_one(role, spec, cpus, args, chunks, queries, meta)


if __name__ == "__main__":
    main()
