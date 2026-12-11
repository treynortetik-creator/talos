// Drives the Railway-shaped stack (docker-compose.railway.yml + .local.yml) through its public edge, like two people and their assistants would:
//   a password person and a (stand-in) Google person each sign in, connect Claude (the OAuth chain a connector runs), and run nyx_search with meaning search ON.
// Prints counts and yes/no lines only. Needs the stack up with the stand-in Google settings; see DEPLOY.md "Run the stack locally".
// The stack's web service gets NYX_DRAFT_SECRET from the compose file (a local placeholder; override it with the variable of the same name).
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { execFileSync } from 'node:child_process';
import { Browser, pkce } from '../test/oauth-helpers.ts';
import { EDGE_ROUTES_HASH } from '../src/edge.ts';

const PUBLIC = process.env.NYX_PUBLIC_URL ?? 'http://127.0.0.1:43960';
const ADMIN = process.env.NYX_STACK_ADMIN_URL ?? 'postgres://nyx_admin:local-admin-password@127.0.0.1:55462/nyx';
const out = (s: string) => console.log(s);
const must = (name: string, cond: boolean, detail = '') => { out(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  ${detail}`}`); if (!cond) process.exitCode = 1; };

const admin = new pg.Pool({ connectionString: ADMIN, max: 2 });
const q = async (sql: string, p: unknown[] = []) => (await admin.query(sql, p)).rows;

// ---- seed: people, a team, and pages. Nothing here shares a word with the question "ceramics".
const mk = async (handle: string, name: string) => (await q('insert into nyx.users (handle, display_name) values ($1,$2) on conflict (handle) do update set display_name = excluded.display_name returning id', [handle, name]))[0].id as string;
const ana = await mk('ana', 'Ana'), cleo = await mk('cleo', 'Cleo');
const pagesIn = async () => Number((await q('select count(*)::int as n from nyx.pages'))[0].n);
if (!(await pagesIn())) {
  const page = (place: string, owner: string, title: string, body: string) => q(
    `insert into nyx.pages (place, owner_user, title, body, source, source_date) values ($1,$2,$3,$4,$5,$6)`, [place, owner, title, body, place === 'mine' ? null : 'handbook', place === 'mine' ? null : '2001-01-01']);
  await page('company', ana, 'Glaze recipes', 'Clay bodies and kiln schedules for the studio.');
  await page('company', ana, 'Quarterly tax calendar', 'Invoice dates and finance deadlines.');
  await page('mine', cleo, 'Cleo pottery diary', 'My private notes on throwing clay and firing the kiln.');
  await page('mine', ana, 'Ana private clay notes', 'Ana only: pottery experiments and glaze tests.');
}
const total = await pagesIn();
const deadline = Date.now() + 120_000;
let emb = 0;
while (Date.now() < deadline && (emb = Number((await q('select count(*)::int as n from nyx.page_embeddings'))[0].n)) < total) await new Promise((r) => setTimeout(r, 1000));
must(`the embedding job embedded every page (${emb} of ${total})`, emb === total);

// ---- the OAuth chain a connector runs, through the edge
async function connect(label: string, b: Browser, signIn: () => Promise<void>) {
  const reg = await fetch(`${PUBLIC}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:5555/callback'], client_name: `Claude (${label})`, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  must(`${label}: the client registers (201)`, reg.status === 201, String(reg.status));
  const clientId = (await reg.json()).client_id as string;
  const { verifier, challenge } = pkce();
  const authz = `/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'http://127.0.0.1:5555/callback', code_challenge: challenge, code_challenge_method: 'S256', state: 's1', resource: `${PUBLIC}/mcp` })}`;
  let au = await b.get(authz);
  must(`${label}: /authorize sends a signed-in person to the consent page`, au.status === 302 && au.location!.startsWith('/oauth/consent'), `${au.status} ${au.location}`);
  const consent = await b.get(au.location!);
  must(`${label}: the consent page is the web app's screen (200)`, consent.status === 200, String(consent.status));
  const reqId = new URL(au.location!, 'http://x').searchParams.get('req')!;
  const dec = await b.post('/oauth/consent', { req: reqId, decision: 'approve' });
  must(`${label}: approving returns a code to the connector's address`, (dec.status === 302 || dec.status === 303) && dec.location!.startsWith('http://127.0.0.1:5555/callback?code='), `${dec.status} ${dec.location?.slice(0, 40)}`);
  const code = new URL(dec.location!).searchParams.get('code')!;
  const tok = await fetch(`${PUBLIC}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: 'http://127.0.0.1:5555/callback', resource: `${PUBLIC}/mcp` }) });
  const tj = await tok.json();
  must(`${label}: /token gives an access token and a refresh token`, tok.status === 200 && !!tj.access_token && !!tj.refresh_token, String(tok.status));
  return tj.access_token as string;
}
async function search(token: string, qtext: string) {
  const r = await fetch(`${PUBLIC}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nyx_search', arguments: { q: qtext } } }) });
  return (await r.json()).result.content[0].text as string;
}

// ---- 1. the password person (cleo)
const bp = new Browser(PUBLIC, PUBLIC);
// The password link comes from the one-off admin service (the same image and command as on Railway), not from a script with a database address.
const COMPOSE = (process.env.NYX_STACK_COMPOSE ?? 'sudo -n docker compose --progress quiet -f docker-compose.railway.yml -f docker-compose.railway.local.yml').split(' ');
const link = execFileSync(COMPOSE[0], [...COMPOSE.slice(1), '--profile', 'admin', 'run', '--rm', '-T', 'admin', 'set-password-link', 'cleo'], { encoding: 'utf8' }).trim().split('\n').pop()!;
const secret = /#s=([A-Za-z0-9_-]+)&u=/.exec(link)![1];
const sp = await bp.post('/auth/set-password', { secret, password: `Correct horse ${randomBytes(6).toString('hex')} battery` });
must('password person: the one-time link sets a password and signs in (303 to /)', sp.status === 303 && sp.location === '/', `${sp.status} ${sp.location}`);
const home = await bp.get('/');
must('password person: the signed-in home page loads through the edge and the web app (200)', home.status === 200, String(home.status));
const tokenCleo = await connect('password person', bp, async () => {});
const cleoSees = await search(tokenCleo, 'ceramics');
if (process.env.DEBUG_TEXT) out(cleoSees);
must('password person: meaning search finds the company page and her own page by meaning ("ceramics")', cleoSees.includes('Glaze recipes') && cleoSees.includes('Cleo pottery diary'));
must('password person: and not the other person\'s private page', !cleoSees.includes('Ana private clay notes'));
must('password person: an unrelated question finds nothing', (await search(tokenCleo, 'volcano')) === 'Nyx has nothing on this');
must('password person: plain search still works (exact word)', (await search(tokenCleo, 'glaze')).includes('Glaze recipes'));

// ---- 2. the stand-in Google person (the allow-listed address). The stand-in provider signs in whoever login_hint names.
async function viaGoogle(email: string) {
  const b = new Browser(PUBLIC, PUBLIC);
  const start = await b.get('/auth/google?return_to=%2F');
  const toProvider = new URL(start.location!);
  toProvider.searchParams.set('login_hint', email);
  const back = await fetch(toProvider, { redirect: 'manual' }); // the browser opens the provider; it sends the person straight back
  const cbUrl = new URL(back.headers.get('location')!);
  const cb = await b.get(`${cbUrl.pathname}${cbUrl.search}`);
  return { b, start, cb };
}
{
  const { b, start, cb } = await viaGoogle('owner@example.com');
  must('google person: /auth/google redirects to the provider', start.status === 302 && start.location!.includes('/authorize?'), `${start.status} ${start.location?.slice(0, 40)}`);
  must('google person: the callback signs the allow-listed person in (302)', cb.status === 302, `${cb.status} ${cb.location}`);
  const tokenOwner = await connect('google person', b, async () => {});
  const ownerSees = await search(tokenOwner, 'ceramics');
  must('google person: meaning search finds the company pages by meaning, not the password person\'s private page', ownerSees.includes('Glaze recipes') && !ownerSees.includes('Cleo pottery diary'));
  const x = await viaGoogle('stranger@example.com');
  must('google person: an address not on NYX_ALLOWED_EMAILS is sent to /sign-in?e=not_allowed', x.cb.status === 303 && x.cb.location === '/sign-in?e=not_allowed', `${x.cb.status} ${x.cb.location}`);
}

// ---- 3. what a stranger from outside can reach
// The edge sends only its exact public paths to the core; the dev shortcuts are not in the image, and the web app has no such page either.
const hz = await fetch(`${PUBLIC}/healthz`);
must('outside: /healthz answers 200 (the edge itself)', hz.status === 200);
must('outside: the edge reports the routes hash its image build wrote, the one the core expects', (await hz.json())?.edge?.routes_hash === EDGE_ROUTES_HASH);
for (const path of ['/auth/dev?user=ana', '/dev/token?user=ana', '/api/me']) {
  const r = await fetch(`${PUBLIC}${path}`, { redirect: 'manual' });
  const body = await r.text();
  must(`outside: ${path} gives no session and no token (status ${r.status})`, r.status !== 200 && !r.headers.get('set-cookie') && !/"token"|access_token/.test(body));
}
await admin.end();
out(process.exitCode ? 'STACK E2E: FAILED' : 'STACK E2E: ALL PASSED');
