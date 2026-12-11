# Nyx model service (text vectors and reranking)

A small private service for two jobs on ordinary CPUs: turning text into vectors (embed) and
re-ordering a short list of candidate pages for a question (rerank). It is Hugging Face
[text-embeddings-inference](https://github.com/huggingface/text-embeddings-inference) (TEI), CPU build,
one container per job. No GPU, nothing paid, nothing leaves the box except the one-time model download
from Hugging Face.

## How this is used in the repository

These files run the two services alone, for trying and benchmarking. What deploys is `railway/embed.Dockerfile` and `railway/rerank.Dockerfile`: the same pinned TEI image, but with the model downloaded at build time (checked against the weights hash in `env.example`) and baked in, a non-root user, and an entrypoint that takes `NYX_MODEL_KEY` as TEI's API key. A test keeps the pins in those Dockerfiles equal to `env.example`. The core talks to them with `NYX_EMBED_URL`, `NYX_RERANK_URL` and `NYX_MODEL_KEY`; see `DEPLOY.md` step 5. This compose file sets no API key: keep it on loopback.

Measured on x86-64 with the deploy images: embed 0.82 GB resident, 6 s to ready; rerank 0.2 GB resident (0.4 GB after a burst); reranking 15 candidates of 300 words 2.3 s on 1 CPU and 1.7 s on 2. The core gives the reranker its own limit (NYX_RERANK_BUDGET_MS, default 1200) and sends only the top 10 candidates (NYX_RERANK_TOP_K).

## Pinned versions

TEI 1.9.4 is the newest stable release on ghcr.io (checked 2026-11-24). The image is pinned by digest:

| Machine | Tag | Digest |
|---|---|---|
| x86-64 (Railway and other x86 Linux) | `cpu-1.9` = `cpu-1.9.4` | `sha256:2538ea1c9640d3763b15af668039d24172d063b42337b0c27796fc2be180c78d` |
| arm64 (Apple Silicon) | `cpu-arm64-1.9` = `cpu-arm64-1.9.4` | `sha256:798cd7615e060a72ccbdf19aa0ada52289c6a0147490195bafaece6ce04d70f1` |

Models are pinned by Hugging Face commit (`REVISION`), so a model author cannot change what you load.

## Settings

Everything that varies is an environment setting, so a deploy only needs to set these. Defaults are in
`docker-compose.yml`; `env.example` lists them all.

| Setting | Meaning |
|---|---|
| `NYX_TEI_IMAGE` | TEI image (required; use the digest for your CPU type) |
| `NYX_EMBED_MODEL`, `NYX_EMBED_REVISION` | embedder and its commit |
| `NYX_RERANK_MODEL`, `NYX_RERANK_REVISION` | reranker and its commit |
| `NYX_CPUS` | CPU cap per container |
| `NYX_MAX_BATCH_TOKENS` | most tokens scheduled per pass (lower = less memory) |

Other settings (container-side, for a non-compose deploy): TEI itself reads `MODEL_ID`, `REVISION`,
`AUTO_TRUNCATE=true` and `MAX_BATCH_TOKENS`; the compose file just maps the `NYX_*` names onto them.

## Run it

```bash
cd models
export NYX_TEI_IMAGE=ghcr.io/huggingface/text-embeddings-inference@sha256:2538ea1c9640d3763b15af668039d24172d063b42337b0c27796fc2be180c78d   # x86; see env.example for arm64
docker compose up -d embed rerank
curl -s localhost:8081/embed  -H 'content-type: application/json' -d '{"inputs":"hello"}' | head -c 80
curl -s localhost:8082/rerank -H 'content-type: application/json' -d '{"query":"capital of France","texts":["Paris is in France","Bananas are yellow"]}'
docker compose down
```

Both ports bind to 127.0.0.1 only. TEI has no login of its own: put it behind the private network
(or a gateway that checks a token), never on a public port.

## Bench

`bench.py` (Python 3, standard library only) starts one container per model and CPU cap, measures it,
stops it, and prints one JSON line per measurement. One container runs at a time.

```bash
cd models
export NYX_TEI_IMAGE=<digest for this machine>
nice -n 15 python3 bench.py --cpus 1,2 | tee bench.jsonl
```

Measurements (`measure` field): `cold_start` (container create to `/health` 200, weights already cached),
`memory_after_load` and `memory_after_bench` (resident memory of the server, `rss_mb`, and the container
cgroup figure), `query_embed` (50 sequential single-query embeds, p50/p95), `embed_pages` (1,000 chunks
of 300 words, client batch 32), `rerank_15` (one query against 15 chunks of 300 words, p50/p95 over
50 calls). `first_start_with_download` is only a download time when the model is not already cached.
Text comes from public-domain books (Project Gutenberg, fetched once into `.bench-cache/`); if the
download fails it falls back to generated words (`--synthetic` forces that).

Flags: `--roles embed,rerank`, `--cpus 1,2`, `--embed model@rev`, `--rerank model@rev` (repeatable),
`--queries`, `--rerank-runs`, `--pages`, `--batch-tokens`. Needs Docker with compose v2.

## Models and measured speed

Licences are the `license` field of each model card on Hugging Face (read 2026-11-24). Sizes are parameter
counts. Speed is from `bench.py` on an Apple M5 (arm64) inside a Colima VM, TEI 1.9.4 arm64, containers
capped with `--cpus`, `NYX_MAX_BATCH_TOKENS=2048`. **Re-run on the x86 box you deploy to: these are not x86 numbers.**

| Model | Role | Licence | Params | RAM (RSS after bench) | Start (cached) | Query embed p50/p95, 1 / 2 CPU | 1,000 pages (300 words), 1 / 2 CPU | Rerank 15 p50/p95, 1 / 2 CPU |
|---|---|---|---|---|---|---|---|---|
| BAAI/bge-base-en-v1.5 | embed | MIT | 109M | 0.87 GB | 1.6 s | 30/38 ms, 21/27 ms | 717 s, 427 s | n/a |
| cross-encoder/ms-marco-MiniLM-L6-v2 | rerank (default) | Apache-2.0 | 23M | 0.40 GB | 1.4 s | n/a | n/a | 1.98/2.25 s, 0.90/0.98 s |
| BAAI/bge-reranker-base | rerank | MIT | 278M | 2.2 GB peak | 3.0 s | n/a | n/a | 12.7/14.1 s, 6.8/7.1 s |
| Alibaba-NLP/gte-reranker-modernbert-base | rerank | Apache-2.0 | 150M | 1.4 GB | 15 s / 6 s | n/a | n/a | 17.3/24.8 s, 8.4/8.8 s |

Start time is container create to ready with the weights already on the cache volume; the first start
also downloads the model.

### Ettin rerankers do not load in TEI 1.9.4

Checked 2026-11-24 against the pinned image. `cross-encoder/ettin-reranker-17m-v1` up to `-400m-v1`
(Apache-2.0) stop at start with `Failed to parse 1_Pooling/config.json: missing field pooling_mode_cls_token`.
On the newer `cpu-arm64-latest` build the 17m model loads but TEI answers "model is not a re-ranker model"
(the published checkpoint is an embedding-style model with dense layers, not a classifier). The third-party
`xpmir/cross-encoder-ettin-*-DistillRankNET` models fail with `missing field global_rope_theta`. So the
third reranker is `cross-encoder/ms-marco-MiniLM-L6-v2` (Apache-2.0, a plain BERT classifier). Retry Ettin
when a TEI release lists support.

### Default

`cross-encoder/ms-marco-MiniLM-L6-v2` is the default reranker: about 8x faster and 4x smaller than the
others for a small quality gap on our private checks. It is English-only; switch with `NYX_RERANK_MODEL`.
