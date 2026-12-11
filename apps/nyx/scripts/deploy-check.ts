// After every edge or core deploy: does the public edge let through what the core expects?
//   node scripts/deploy-check.ts <public-url> [--core <core-url>]
// Exits 0 only when every check holds; otherwise prints one plain line per failure and exits 1.
// The core's expectations come from this checkout (src/edge.ts: check out the commit the core runs), or, with --core, from that core's own
// /healthz (a private address: only from inside the platform's network). It sends no real data (zeros), needs no account, and never prints the
// random upload token it makes up. Run it once per deploy, not in a loop: each run spends one of the core's ten wrong upload tokens a minute.
import { randomBytes, randomUUID } from 'node:crypto';
import { EDGE_GENERAL_MAX, EDGE_ROUTES_HASH, EDGE_UPLOAD_MAX } from '../src/edge.ts';
import { post } from './deploy-post.ts';

const args = process.argv.slice(2);
const coreAt = args.indexOf('--core');
const coreUrl = coreAt >= 0 ? args.splice(coreAt, 2)[1] : undefined;
const base = args[0]?.replace(/\/+$/, '');
if (!base || !/^https?:\/\//.test(base) || (coreAt >= 0 && !coreUrl)) {
  console.error('usage: node scripts/deploy-check.ts <public-url> [--core <core-url>]');
  process.exit(2);
}
const ORIGIN = new URL(base).origin;
const SIZE = 2 * 1024 * 1024; // over the general cap, far under the upload cap
const failures: string[] = [];
const fail = (line: string) => failures.push(line);

const json = (s: string): any => { try { return JSON.parse(s); } catch { return undefined; } };
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Caddy's own 413 has no body; the core's is JSON and the web app's is text. */
const who413 = (body: string) => (body === '' ? 'the edge cut the body (its upload cap is missing or too low)' : 'refused by the app behind the edge, not the edge');
const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(15_000) });

// What the core expects.
const HASH = /^[0-9a-f]{64}$/;
const short = (h: string) => `${h.slice(0, 12)}...`;
let expect = { upload_max: EDGE_UPLOAD_MAX as number, routes_hash: EDGE_ROUTES_HASH as string, from: 'this checkout' };
if (coreUrl) {
  try {
    const r = await get(`${coreUrl.replace(/\/+$/, '')}/healthz`);
    const j = json(await r.text());
    if (r.status !== 200 || typeof j?.upload_max !== 'number' || typeof j?.routes_hash !== 'string' || !HASH.test(j.routes_hash)) fail(`core /healthz: ${r.status}, without upload_max and routes_hash (a core older than this check? deploy the core again)`);
    else expect = { upload_max: j.upload_max, routes_hash: j.routes_hash, from: 'the core' };
  } catch (e) { fail(`core /healthz: no answer (${why(e)})`); }
}

// 1. The edge says what it allows, and which Caddyfile and routes.caddy it was built from (the hash its image build wrote; see edge/Dockerfile).
//    Caddy puts the hash file's text into the answer as it is, so only 64 hex digits are taken as a hash, and the text itself is never printed.
try {
  const r = await get(`${base}/healthz`);
  const text = await r.text();
  const body = json(text);
  const edge = body?.edge;
  const fix = coreUrl ? 'deploy the edge from the commit the core runs' : 'deploy the edge again, or check out the commit that is deployed and run this again';
  if (r.status !== 200) fail(`edge /healthz: ${r.status}, not 200`);
  else if (body === undefined) fail(`edge /healthz: 200 but not JSON (${text.length} bytes): a malformed routes_hash file breaks the answer; build and deploy the edge from edge/Dockerfile`);
  else if (!edge) fail(`edge /healthz: says no upload_max or routes_hash (an edge older than the import upload paths, or a dev edge, which sends /healthz to the web app; deploy the edge again)`);
  else {
    if (edge.upload_max !== expect.upload_max) fail(`edge /healthz: upload_max is ${edge.upload_max}, ${expect.from} expects ${expect.upload_max} (${fix})`);
    if (edge.routes_hash === undefined) fail(`edge /healthz: says no routes_hash${edge.routes !== undefined ? ` (routes ${JSON.stringify(edge.routes)})` : ''}: an edge built before the routes hash; deploy the edge again`);
    else if (edge.routes_hash === '') fail(`edge /healthz: routes_hash is empty: this edge was not built by edge/Dockerfile, which writes the hash (/etc/caddy/routes.sha256); build and deploy the edge from edge/Dockerfile`);
    else if (typeof edge.routes_hash !== 'string' || !HASH.test(edge.routes_hash)) fail(`edge /healthz: routes_hash is malformed (not 64 hex digits; ${typeof edge.routes_hash === 'string' ? `${edge.routes_hash.length} characters` : typeof edge.routes_hash}): build and deploy the edge from edge/Dockerfile`);
    else if (edge.routes_hash !== expect.routes_hash) fail(`edge /healthz: routes_hash is ${short(edge.routes_hash)}, ${expect.from} expects ${short(expect.routes_hash)}: the edge runs another edge/Caddyfile or edge/routes.caddy (${fix})`);
  }
} catch (e) { fail(`edge /healthz: no answer (${why(e)})`); }

// 2. The one-time upload path reaches the core with a body over 1 MB: the core refuses the made-up token itself (JSON), the edge does not cut it.
//    The core answers before it reads the body, so this shows the route, not the cap; check 3 shows the cap.
try {
  const token = `${randomUUID()}.${randomBytes(32).toString('base64url')}`;
  const r = await post(`${base}/upload/import/${token}`, SIZE);
  const code = json(r.body)?.error?.code;
  if (r.status === 413) fail(`POST /upload/import/<token> with 2 MB: 413, ${who413(r.body)}`);
  else if (r.status === 429 && code === 'too_many') { /* the core's own answer: too many wrong tokens from this address in the last minute */ }
  else if (![401, 403, 404].includes(r.status) || typeof code !== 'string') fail(`POST /upload/import/<token> with 2 MB: ${r.status}, not the core's own refusal (401, 403, 404 or 429 JSON)`);
} catch (e) { fail(`POST /upload/import/<token> with 2 MB: no answer (${why(e)})`); }

// 3. The web app's folder or zip upload. With its own Origin and no session the web app reads the whole body and only then answers (401), so a
//    cap below 2 MB anywhere in front of it shows up here as a 413, however slow the network is.
try {
  const r = await post(`${base}/import/upload`, SIZE, { headers: { origin: ORIGIN, accept: 'application/json', 'content-type': 'multipart/form-data; boundary=deploycheck' } });
  if (r.status === 413) fail(`POST /import/upload with 2 MB: 413, ${who413(r.body)}`);
  else if (r.status !== 401) fail(`POST /import/upload with 2 MB: ${r.status}, not the web app's 401 after reading the whole body`);
} catch (e) { fail(`POST /import/upload with 2 MB: no answer (${why(e)})`); }

// 4. Every other path keeps the general cap: a body that says it is 2 MB is refused at once, and one of unknown length is cut as it is read.
//    The second goes to the web app's upload page by a spelling the edge does not count as the upload (a query string): the web app would read
//    all of it and answer 401, so only the edge's read cap can make it a 413.
//    Both must SEE the edge's 413 (an error is never taken for one), and an edge that refuses a body closes the connection while the rest of it is
//    on its way, which can reset it before the answer is read (scripts/deploy-post.ts). So the first sends its 2 MB only when the edge asks for it
//    (Expect: 100-continue): the edge answers 413 at once and nothing is left unsent. The second sends one byte over the cap: the edge has read the
//    whole body when it refuses, so nothing is left unread either, and an edge whose cap is any higher lets it through to the web app. Each is
//    tried once more after a connection error without an answer.
try {
  const r = await post(`${base}/deploy-check-capped`, SIZE, { expectContinue: true, retries: 1 });
  if (r.status !== 413 || r.body !== '') fail(`POST /deploy-check-capped with 2 MB: ${r.status}, not the edge's own 413 (the ${EDGE_GENERAL_MAX}-byte cap is not in place)`);
} catch (e) { fail(`POST /deploy-check-capped with 2 MB: no answer (${why(e)})`); }
try {
  const r = await post(`${base}/import/upload?deploy-check=1`, EDGE_GENERAL_MAX + 1, { chunked: true, retries: 1, headers: { origin: ORIGIN, accept: 'application/json', 'content-type': 'multipart/form-data; boundary=deploycheck' } });
  if (r.status !== 413 || r.body !== '') fail(`POST /import/upload?deploy-check=1 with ${EDGE_GENERAL_MAX + 1} bytes chunked: ${r.status}, not the edge's own 413 (the ${EDGE_GENERAL_MAX}-byte cap is not applied as the body is read)`);
} catch (e) { fail(`POST /import/upload?deploy-check=1 with ${EDGE_GENERAL_MAX + 1} bytes chunked: no answer (${why(e)})`); }

if (failures.length) { for (const f of failures) console.log(`FAIL ${f}`); process.exit(1); }
console.log(`deploy-check: OK (edge upload_max ${expect.upload_max}, routes_hash ${short(expect.routes_hash)}, as ${expect.from} expects; 2 MB passes on both upload paths and is read in full by the web app; 413 elsewhere, declared or chunked one byte over the cap)`);
