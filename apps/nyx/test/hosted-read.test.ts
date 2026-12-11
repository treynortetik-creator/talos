import { afterAll, beforeAll, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, PAST, type TestDb, type World } from './helpers.ts';
import { authorizeUrl, connect, mcpCall, pkce, PUBLIC, register, setPassword, startAuth, tokenPost, type Auth } from './oauth-helpers.ts';

const callback = 'https://relay.example.com/oauth/nyx';
const password = 'example test passphrase';
let db: TestDb, world: World, auth: Auth;
let mine: string, team: string, company: string;
beforeAll(async () => {
  db = await createTestDb();
  world = await seedWorld(db);
  auth = await startAuth(db, { relayCallback: callback });
  await setPassword(auth, db, 'ben', password);
  await setPassword(auth, db, 'cleo', password);
  mine = await addPage(db, { place: 'mine', owner: world.ben, title: 'Juniper notes', body: 'Private notes.' });
  team = await addPage(db, { place: 'team', owner: world.ana, team: world.atlas, title: 'Juniper team', source: 'Minutes', source_date: PAST });
  company = await addPage(db, { place: 'company', owner: world.ana, title: 'Juniper policy', source: 'Handbook', source_date: PAST });
});
afterAll(async () => { await auth.close(); await db.drop(); });
async function grant(handle = 'ben', name = 'Memory') {
  const client = await register(auth, callback, name);
  return connect(auth, handle, password, { scope: 'pages:read', client, redirect: callback });
}
function read(path: string, token: string) {
  return fetch(auth.base + '/read/' + path, { headers: { authorization: 'Bearer ' + token } });
}
it('returns approval or cancellation to exactly the registered relay with issuer and state', async () => {
  await expect(register(auth, callback + '/other')).rejects.toThrow();
  const g = await grant();
  expect(g.tok.status).toBe(200);
  expect(g.page.text).toContain('Memory');
  expect(g.cb.origin + g.cb.pathname).toBe(callback);
  expect(g.cb.searchParams.get('iss')).toBe(PUBLIC);
  const next = await g.browser.get(authorizeUrl(g.clientId, pkce().challenge, { redirect: callback, state: 'cancel-state', scope: 'pages:read' }));
  await g.browser.get(next.location!);
  const req = new URL(next.location!, PUBLIC).searchParams.get('req')!;
  const result = new URL((await g.browser.post('/oauth/consent', { req, decision: 'deny' })).location!);
  expect(result.origin + result.pathname).toBe(callback);
  expect(Object.fromEntries(result.searchParams)).toEqual({ iss: PUBLIC, state: 'cancel-state', error: 'access_denied' });
});
it('searches and opens only currently visible pages, including after team removal', async () => {
  const member = (await grant()).tok.json.access_token;
  const outsider = (await grant('cleo')).tok.json.access_token;
  const search = async (t: string) => (await (await read('search?q=juniper', t)).json()).items;
  for (const [id, scope, team_name] of [[mine, 'mine', null], [team, 'team', 'Atlas'], [company, 'company', null]]) {
    const ref = { id, scope, team_name, citation: PUBLIC + '/page/' + id };
    expect(await search(member)).toContainEqual(expect.objectContaining(ref));
    expect(await (await read('open?id=' + id, member)).json()).toMatchObject(ref);
  }
  expect((await search(outsider)).map((p: { id: string }) => p.id)).toEqual([company]);
  expect((await read('open?id=' + mine, outsider)).status).toBe(404);
  expect((await read('open?id=' + team, outsider)).status).toBe(404);
  expect((await read('open?id=' + company, outsider)).status).toBe(200);
  await db.admin.query('delete from nyx.team_members where team_id=$1 and user_id=$2', [world.atlas, world.ben]);
  expect((await read('open?id=' + team, member)).status).toBe(404);
});
it('requires a live scoped grant even when a browser session exists', async () => {
  const g = await grant();
  expect((await g.browser.get('/read/search?q=juniper')).status).toBe(401);
  expect((await read('open?id=' + mine, (await connect(auth, 'ben', password, {scope: 'chart:read'})).tok.json.access_token)).status).toBe(403);
  const sibling = await connect(auth, 'ben', password, { client: g.clientId, redirect: callback, scope: 'pages:read' });
  const params = new URLSearchParams({ client_id: g.clientId, token: g.tok.json.refresh_token });
  expect((await fetch(auth.base + '/revoke', {method: 'POST', body: params})).status).toBe(200);
  expect((await read('open?id=' + mine, g.tok.json.access_token)).status).toBe(401);
  expect((await read('open?id=' + mine, sibling.tok.json.access_token)).status).toBe(200);
  const fresh = await grant();
  auth.clock.advance(16 * 60_000);
  expect((await read('search?q=juniper', fresh.tok.json.access_token)).status).toBe(401);
});
it('shares one rotation within Memory, persists before returning, and keeps the agent grant usable', async () => {
  const { consumerRefresh } = await import('../src/consumer-refresh.ts');
  const memory = await grant();
  const agent = await grant('ben', 'Thread agent');
  let stored = memory.tok.json;
  let rotations = 0;
  const refresh = consumerRefresh(async () => {
    rotations++;
    const response = await tokenPost(auth, { grant_type: 'refresh_token', client_id: memory.clientId, refresh_token: stored.refresh_token });
    expect(response.status).toBe(200);
    return response.json;
  }, async tokens => { stored = tokens; });
  const use = async () => {
    const tokens = await refresh();
    expect(stored).toEqual(tokens);
    return (await read('open?id=' + mine, tokens.access_token)).status;
  };
  expect(await Promise.all([use(), use()])).toEqual([200, 200]);
  expect(rotations).toBe(1);
  expect(stored.refresh_token).not.toBe(memory.tok.json.refresh_token);
  expect((await read('open?id=' + mine, memory.tok.json.access_token)).status).toBe(200);
  expect(await use()).toBe(200);
  const other = await tokenPost(auth, { grant_type: 'refresh_token', client_id: agent.clientId, refresh_token: agent.tok.json.refresh_token });
  expect((await read('open?id=' + mine, other.json.access_token)).status).toBe(200);
});
it('retries a failed credential write before rotating again', async () => {
  const { consumerRefresh } = await import('../src/consumer-refresh.ts');
  let rotations = 0;
  let writes = 0;
  const refresh = consumerRefresh(async () => ++rotations, async () => {
    if (++writes === 1) throw new Error('storage unavailable');
  });
  const first = refresh();
  await expect(first).rejects.toThrow('storage unavailable');
  expect(await refresh()).toBe(1);
  expect(writes).toBe(2);
});
it('turning NYX_RELAY_CALLBACK off hides /read, even from a live granted token', async () => {
  const token = (await grant()).tok.json.access_token;
  expect((await read('search?q=juniper', token)).status).toBe(200);
  const off = await startAuth(db, {});
  try {
    for (const path of ['search?q=juniper', 'open?id=' + mine]) {
      const r = await fetch(off.base + '/read/' + path, { headers: { authorization: 'Bearer ' + token } });
      expect(r.status).toBe(404);
      expect(await r.text()).not.toContain('Juniper');
    }
    const meta = await (await fetch(off.base + '/.well-known/oauth-protected-resource')).json();
    expect(meta.scopes_supported).not.toContain('pages:read');
    await expect(register(off, callback)).rejects.toThrow();
  } finally {
    await off.close();
  }
});

async function mcpTools(token: string): Promise<{ status: number; names: string[] }> {
  const r = await fetch(auth.base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  const text = await r.text();
  const body = r.status === 200 ? JSON.parse(text) : { result: { tools: [] } };
  return { status: r.status, names: body.result.tools.map((t: { name: string }) => t.name).sort() };
}
it('lets a pages:read grant use /mcp with the two read tools only, and leaves scope nyx whole', async () => {
  const reader = (await grant()).tok.json.access_token;
  expect(await mcpTools(reader)).toEqual({ status: 200, names: ['nyx_open', 'nyx_search'] });
  const found = await mcpCall(auth, reader, 'nyx_search', { q: 'juniper' });
  expect(found.status).toBe(200);
  expect(found.text).toContain('Juniper notes');
  const write = await mcpCall(auth, reader, 'nyx_remember', { action: 'list' });
  expect(write.text).toMatch(/not found|unknown|disabled/i);
  expect(write.text).not.toContain('Juniper');
  const full = (await connect(auth, 'ben', password, { client: await register(auth, callback, 'Direct') , redirect: callback })).tok.json.access_token;
  const all = await mcpTools(full);
  expect(all.status).toBe(200);
  expect(all.names).toEqual(expect.arrayContaining(['nyx_open', 'nyx_search', 'nyx_remember', 'nyx_propose', 'nyx_review', 'nyx_setup']));
});
it('keeps /mcp closed to a grant with neither scope', async () => {
  const chart = (await connect(auth, 'ben', password, { scope: 'chart:read' })).tok.json.access_token;
  expect((await mcpTools(chart)).status).toBe(403);
});
it('stops a revoked pages:read grant at /mcp as it does at /read', async () => {
  const g = await grant();
  expect((await mcpTools(g.tok.json.access_token)).status).toBe(200);
  const params = new URLSearchParams({ client_id: g.clientId, token: g.tok.json.refresh_token });
  expect((await fetch(auth.base + '/revoke', { method: 'POST', body: params })).status).toBe(200);
  expect((await read('open?id=' + mine, g.tok.json.access_token)).status).toBe(401);
  expect((await mcpTools(g.tok.json.access_token)).status).toBe(401);
  expect((await mcpCall(auth, g.tok.json.access_token, 'nyx_open', { id: mine })).text).not.toContain('Juniper');
});
it('turns a pages:read grant away from /mcp with 403 while hosted relay access is off, and leaves scope nyx alone', async () => {
  const token = (await grant()).tok.json.access_token;
  const full = (await connect(auth, 'ben', password, { client: await register(auth, callback, 'Direct'), redirect: callback })).tok.json.access_token;
  const off = await startAuth(db, {});
  try {
    expect((await mcpTools(token)).status).toBe(200);
    const r = await fetch(off.base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(r.status).toBe(403);
    expect(r.headers.get('www-authenticate')).toContain('insufficient_scope');
    expect((await mcpCall(off, full, 'nyx_search', { q: 'juniper' })).status).toBe(200);
  } finally {
    await off.close();
  }
});
