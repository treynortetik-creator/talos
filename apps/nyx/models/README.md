# Nyx model service (text vectors and reranking)

A small private service for two jobs on ordinary CPUs: turning text into vectors (embed) and
re-ordering a short list of candidate pages for a question (rerank). It is Hugging Face
[text-embeddings-inference](https://github.com/huggingface/text-embeddings-inference) (TEI), CPU build,
one container per job. No GPU, nothing paid, nothing leaves the box except the one-time model download
from Hugging Face.

These files run the two services alone, for trying and benchmarking. What deploys is `railway/embed.Dockerfile` and `railway/rerank.Dockerfile`; see `DEPLOY.md` step 5. Keep the pins in those Dockerfiles equal to `env.example`, which has every setting and the image digest for x86-64 and for Apple Silicon.

## Run it

```bash
cd models
export NYX_TEI_IMAGE=ghcr.io/huggingface/text-embeddings-inference@sha256:2538ea1c9640d3763b15af668039d24172d063b42337b0c27796fc2be180c78d   # x86; see env.example for arm64
docker compose up -d embed rerank
curl -s localhost:8081/embed  -H 'content-type: application/json' -d '{"inputs":"hello"}' | head -c 80
curl -s localhost:8082/rerank -H 'content-type: application/json' -d '{"query":"capital of France","texts":["Paris is in France","Bananas are yellow"]}'
docker compose down
```

Both ports bind to 127.0.0.1 only. This compose file sets no API key: keep it on loopback, never on a public port.

## Bench

`bench.py` (Python 3, standard library only) starts one container per model and CPU cap, measures it,
stops it, and prints one JSON line per measurement (`python3 bench.py --help` lists the flags). Needs Docker with compose v2.

```bash
nice -n 15 python3 bench.py --cpus 1,2 | tee bench.jsonl
```

## Models

| Model | Role | License |
|---|---|---|
| BAAI/bge-base-en-v1.5 | embed | MIT |
| cross-encoder/ms-marco-MiniLM-L6-v2 | rerank (default) | Apache-2.0 |

The default reranker is about 8x faster and 4x smaller than BAAI/bge-reranker-base (MIT) and Alibaba-NLP/gte-reranker-modernbert-base
(Apache-2.0) for a small quality gap. It is English-only. The `cross-encoder/ettin-reranker` models do not load in TEI 1.9.4.
