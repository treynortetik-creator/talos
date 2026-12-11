// Meaning search: an optional second way to find pages, merged into nyx_search, never instead of it.
// Everything here is best effort. If the model service is slow, down or wrong, search answers exactly as plain search does, within 2 seconds.
// Page text and queries are never logged.
import type pg from 'pg';
import { withUser } from './db.ts';
import { markConflicts, searchByMeaning, type Hit } from './search.ts';

export const SEARCH_BUDGET_MS = 2000;
/** The query embed has its own short limit (inside the 2 s), so a slow embedder leaves time for the database part. */
export const EMBED_QUERY_BUDGET_MS = 1000;
/** The reranker has its own limit (NYX_RERANK_BUDGET_MS, default 1200 ms), also inside the 2 s: late or failed means the merged (RRF) order is returned as it is. */
export const DEFAULT_RERANK_BUDGET_MS = 1200;
/** Only this many of the top merged candidates go to the reranker (NYX_RERANK_TOP_K); the rest keep their merged order below them. */
export const DEFAULT_RERANK_TOP_K = 10;
/** Counters since the process started. `rerank_late` counts reranks that ran out of their budget, `rerank_skipped` those not tried because too little of the 2 s was left, `rerank_failed` those that failed or answered nonsense. Never any query or page text. */
export const counters = { rerank_late: 0, rerank_skipped: 0, rerank_failed: 0 };

/** The default model ids (also what the TEI images are built with). The core records the embedder's id with every vector it stores. */
export const DEFAULT_EMBED_MODEL = 'BAAI/bge-base-en-v1.5';
export const DEFAULT_RERANK_MODEL = 'cross-encoder/ms-marco-MiniLM-L6-v2';
/** Every stored vector has this many numbers (migration 018: vector(768)). A service that answers another length is refused. */
export const EMBED_DIM = 768;
/** Most words of one candidate's text sent to the reranker. */
export const RERANK_WORDS = 180;
/** For bge-base-en-v1.5, from the model owner's evaluation (128 real questions over 5,291 notes): the distance to the closest correct page is p50 0.374, p90 0.516, p95 0.546, max 0.603; 0.55 keeps 95% of correct pages and leaves no question with nothing. It does not keep unrelated pages out: the reranker orders what passes. */
export const DEFAULT_MAX_DISTANCE = 0.55;

/** A model key is 32 or more characters from this set only: nothing TEI would print escaped, nothing a shell or a log line could mangle. */
export const MODEL_KEY_RE = /^[A-Za-z0-9._~+/=-]{32,}$/;

export interface ModelInfo { model: string; dim: number }
export interface Embedded { model: string; dim: number; vectors: number[][] }

/** The one name a stored vector carries: the embedder id from settings (NYX_EMBED_MODEL) and the first 12 characters of the revision the service reports (`id@revision`). A different id or revision re-embeds; two never share a row. */
export const modelId = (m: { model: string }) => m.model;

export interface ModelApi {
  /** Which embedder answers, checked against the setting. Throws when the service runs another model or has another vector length. */
  info(timeoutMs: number): Promise<ModelInfo>;
  embed(texts: string[], timeoutMs: number): Promise<Embedded>;
  /** One score per document, in the order given (higher is better). */
  rerank(query: string, docs: string[], timeoutMs: number): Promise<number[]>;
}

export const capWords = (text: string, n = RERANK_WORDS) => {
  const w = text.trim().split(/\s+/);
  return w.length <= n ? w.join(' ') : w.slice(0, n).join(' ');
};

export interface TeiSettings { embedUrl: string; rerankUrl: string; key: string; embedModel?: string; rerankModel?: string }

/**
 * HTTP client for the two private text-embeddings-inference (TEI) services. Errors carry the status only, never a body.
 * TEI shapes: POST /embed {inputs, truncate} -> number[][]; POST /rerank {query, texts, truncate} -> [{index, score}]; GET /info -> {model_id, ...}.
 * Each service's /info is checked against the model id in settings (and again every minute), so the id recorded with a vector is the model that made it.
 */
export function teiModelApi(s: TeiSettings, fetchFn: typeof fetch = fetch): ModelApi {
  const embedModel = s.embedModel ?? DEFAULT_EMBED_MODEL, rerankModel = s.rerankModel ?? DEFAULT_RERANK_MODEL;
  const embedBase = s.embedUrl.replace(/\/+$/, ''), rerankBase = s.rerankUrl.replace(/\/+$/, '');
  const call = async (base: string, path: string, body: unknown, timeoutMs: number): Promise<any> => {
    const res = await fetchFn(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${s.key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) { void res.body?.cancel(); throw new Error(`model service answered ${res.status}`); }
    return res.json();
  };
  const verified = new Map<string, { until: number; sha: string }>();
  /** Checks the service's /info against the id in settings; returns the revision it reports (12 characters). Re-checked every minute. */
  const verify = async (base: string, want: string, timeoutMs: number): Promise<string> => {
    const hit = verified.get(base);
    if (hit && hit.until > Date.now()) return hit.sha;
    const info = await call(base, '/info', undefined, timeoutMs);
    if (info?.model_id !== want) throw new Error('model service runs another model than the setting');
    if (typeof info.model_sha !== 'string' || !/^[0-9a-f]{12,}$/.test(info.model_sha)) throw new Error('model service did not report its revision');
    const sha = info.model_sha.slice(0, 12);
    verified.set(base, { until: Date.now() + 60_000, sha });
    return sha;
  };
  return {
    async info(t) { const sha = await verify(embedBase, embedModel, t); return { model: `${embedModel}@${sha}`, dim: EMBED_DIM }; },
    async embed(texts, t) {
      const t0 = Date.now();
      const sha = await verify(embedBase, embedModel, t);
      const vectors = await call(embedBase, '/embed', { inputs: texts, truncate: true }, Math.max(t - (Date.now() - t0), 50));
      if (!Array.isArray(vectors) || vectors.length !== texts.length || !vectors.every((v) => Array.isArray(v) && v.length === EMBED_DIM && v.every((x) => typeof x === 'number' && Number.isFinite(x)))) {
        throw new Error('model service answered something that is not one 768-number vector per text');
      }
      return { model: `${embedModel}@${sha}`, dim: EMBED_DIM, vectors };
    },
    async rerank(query, docs, t) {
      const t0 = Date.now();
      await verify(rerankBase, rerankModel, t);
      const r = await call(rerankBase, '/rerank', { query, texts: docs.map((d) => capWords(d)), truncate: true }, Math.max(t - (Date.now() - t0), 50));
      const scores: number[] = new Array(docs.length);
      if (!Array.isArray(r) || r.length !== docs.length) throw new Error('model service answered the wrong number of scores');
      for (const e of r) {
        if (!Number.isInteger(e?.index) || e.index < 0 || e.index >= docs.length || scores[e.index] !== undefined || !Number.isFinite(e.score)) throw new Error('model service answered an unusable score list');
        scores[e.index] = e.score;
      }
      return scores;
    },
  };
}

export interface SemanticConfig {
  api: ModelApi;
  /** Cosine distance past which a page is not a match (0 = identical, 1 = unrelated). Default DEFAULT_MAX_DISTANCE. */
  maxDistance?: number;
  /** Most milliseconds the reranker may take (default DEFAULT_RERANK_BUDGET_MS); never more than what is left of the 2 s. */
  rerankBudgetMs?: number;
  /** How many of the top merged candidates are reranked (default DEFAULT_RERANK_TOP_K). */
  rerankTopK?: number;
  /** Gets a counter line (name and total only) each time a rerank is late. */
  log?: (line: string) => void;
  rerank?: boolean;
}

const RRF_K = 60;

/**
 * Merges the meaning results into the plain hits (reciprocal rank fusion), optionally re-ordered by the reranker, inside one 2 s budget.
 * Returns the plain hits untouched on any failure. A savepoint keeps a failed query from poisoning the caller's transaction.
 */
export async function mergeMeaning(c: pg.PoolClient, cfg: SemanticConfig, q: string, place: string | null, plain: Hit[]): Promise<Hit[]> {
  const t0 = Date.now();
  const left = () => SEARCH_BUDGET_MS - (Date.now() - t0);
  try {
    const emb = await cfg.api.embed([q], Math.min(EMBED_QUERY_BUDGET_MS, left()));
    if (emb.vectors.length !== 1 || emb.vectors[0].length !== emb.dim) return plain;
    await c.query('savepoint nyx_meaning');
    let sem: Hit[];
    try {
      // The database part of the 2 s budget: the remaining time, not the request's 5 s. Set inside the savepoint (a rollback to it undoes it) and put back after.
      const prev = (await c.query("select current_setting('statement_timeout') as v")).rows[0].v as string;
      await c.query("select set_config('statement_timeout', $1, true)", [String(Math.max(left(), 100))]);
      sem = await searchByMeaning(c, emb.vectors[0], modelId(emb), place, cfg.maxDistance ?? DEFAULT_MAX_DISTANCE);
      await c.query("select set_config('statement_timeout', $1, true)", [prev]);
      await c.query('release savepoint nyx_meaning');
    } catch {
      await c.query('rollback to savepoint nyx_meaning').catch(() => {});
      return plain;
    }
    if (!sem.length) return plain;
    const score = new Map<string, number>();
    const byId = new Map<string, Hit>();
    for (const list of [plain, sem]) list.forEach((h, i) => {
      score.set(h.id, (score.get(h.id) ?? 0) + 1 / (RRF_K + i + 1));
      if (!byId.has(h.id)) byId.set(h.id, h);
    });
    let merged = [...byId.values()].sort((a, b) => score.get(b.id)! - score.get(a.id)!).slice(0, 25);
    if (cfg.rerank !== false && merged.length > 1 && left() <= 300) {
      counters.rerank_skipped++; cfg.log?.(`counter rerank_skipped=${counters.rerank_skipped}`); // not tried: too little of the 2 s was left
    }
    if (cfg.rerank !== false && merged.length > 1 && left() > 300) {
      const top = merged.slice(0, Math.max(2, cfg.rerankTopK ?? DEFAULT_RERANK_TOP_K));
      const rest = merged.slice(top.length);
      try {
        // Excerpts come through the same read policy as everything else: a page the reader cannot see has no row here.
        const ex = await c.query('select id, left(body, 1500) as excerpt from nyx.pages where id = any($1::uuid[])', [top.map((h) => h.id)]);
        const excerpt = new Map<string, string>(ex.rows.map((r) => [r.id, r.excerpt]));
        const docs = top.map((h) => `${h.title}. ${h.one_line} ${excerpt.get(h.id) ?? ''}`); // the client cuts each to 180 words
        const scores = await cfg.api.rerank(q, docs, Math.min(cfg.rerankBudgetMs ?? DEFAULT_RERANK_BUDGET_MS, left()));
        if (scores.length === top.length && scores.every((s) => Number.isFinite(s))) {
          const rs = new Map(top.map((h, i) => [h.id, scores[i]]));
          merged = [...[...top].sort((a, b) => rs.get(b.id)! - rs.get(a.id)!), ...rest];
        } else throw new Error('unusable scores');
      } catch (e) {
        // Keep the merged order. A rerank that ran out of its time is counted (a number only, never text).
        const name = (e as { name?: string })?.name;
        if (name === 'TimeoutError' || name === 'AbortError') { counters.rerank_late++; cfg.log?.(`counter rerank_late=${counters.rerank_late}`); }
        else { counters.rerank_failed++; cfg.log?.(`counter rerank_failed=${counters.rerank_failed}`); }
      }
    }
    markConflicts(merged);
    return merged;
  } catch {
    return plain;
  }
}

// ---------------------------------------------------------------- embedding job

const toVec = (v: number[]) => `[${v.join(',')}]`;

/**
 * One batch: pages (any place) that have no vector from the CURRENT model for their current version. A page whose vector came from another
 * model is picked up the same way, and its row is replaced: vectors of two models never sit side by side.
 */
export async function embedOnce(pool: pg.Pool, api: ModelApi, batch = 16): Promise<number> {
  const info = await api.info(5000);
  const model = modelId(info);
  const rows = (await withUser(pool, null, (c) => c.query('select id, version, doc from nyx.embed_pending($1, $2)', [model, batch]))).rows;
  if (!rows.length) return 0;
  const res = await api.embed(rows.map((r) => r.doc as string), 60_000);
  if (modelId(res) !== model || res.dim !== info.dim || res.vectors.length !== rows.length) throw new Error('model changed while embedding; will retry');
  let n = 0;
  for (let i = 0; i < rows.length; i++) {
    if (res.vectors[i].length !== res.dim) continue;
    const ok = await withUser(pool, null, async (c) => (await c.query('select nyx.embed_store($1, $2, $3, $4, $5) as ok', [rows[i].id, rows[i].version, model, res.dim, toVec(res.vectors[i])])).rows[0].ok as boolean);
    if (ok) n++;
  }
  return n;
}

/** The background job: embeds new and changed pages, then rests. Logs counts and error classes only. Returns a stop function. */
export function startEmbedJob(pool: pg.Pool, api: ModelApi, opts: { intervalMs?: number; log?: (m: string) => void } = {}): () => void {
  const log = opts.log ?? ((m) => console.log(m));
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    let more = false;
    try {
      const n = await embedOnce(pool, api);
      if (n) log(`embedded ${n} page(s)`);
      more = n > 0;
    } catch (e) {
      const err = e as { code?: string; name?: string };
      log(`embed job: ${err.code ?? err.name ?? 'error'}`); // never the message: it could carry text
    }
    if (!stopped) timer = setTimeout(tick, more ? 50 : (opts.intervalMs ?? 30_000));
  };
  timer = setTimeout(tick, 1000);
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
