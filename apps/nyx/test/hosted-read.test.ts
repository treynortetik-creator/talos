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

it('NYX_RELAY_CALLBACK may list several relays: each one connects and reads, any other address is refused', async () => {
  const second = 'https://relay-two.example.org/oauth/nyx';
  const both = await startAuth(db, { relayCallback: `${callback}, ${second}` });
  try {
    const meta = await (await fetch(both.base + '/.well-known/oauth-protected-resource')).json();
    expect(meta.scopes_supported).toContain('pages:read');
    for (const relay of [callback, second]) {
      const client = await register(both, relay, 'Memory');
      const g = await connect(both, 'ben', password, { scope: 'pages:read', client, redirect: relay });
      expect(g.tok.status, relay).toBe(200);
      expect(g.cb.origin + g.cb.pathname).toBe(relay);
      expect(g.page.text).toContain('started connecting this app');
      const r = await fetch(both.base + '/read/search?q=juniper', { headers: { authorization: 'Bearer ' + g.tok.json.access_token } });
      expect(r.status, relay).toBe(200);
    }
    for (const bad of ['https://relay-three.example.org/oauth/nyx', second + '/x', `${callback},${second}`])
      await expect(register(both, bad), bad).rejects.toThrow();
  } finally {
    await both.close();
  }
});
it('dropping a relay from the list cuts off its live grants at once, and leaves the other relay working', async () => {
  const second = 'https://relay-two.example.org/oauth/nyx';
  const both = await startAuth(db, { relayCallback: `${callback},${second}` });
  let tokA = '', tokB = '';
  try {
    for (const relay of [callback, second]) {
      const g = await connect(both, 'ben', password, { scope: 'pages:read', client: await register(both, relay, 'Memory'), redirect: relay });
      if (relay === callback) tokA = g.tok.json.access_token; else tokB = g.tok.json.access_token;
    }
  } finally {
    await both.close();
  }
  const onlyA = await startAuth(db, { relayCallback: callback });
  try {
    const get = (token: string) => fetch(onlyA.base + '/read/search?q=juniper', { headers: { authorization: 'Bearer ' + token } });
    expect((await get(tokA)).status).toBe(200);
    const r = await get(tokB);
    expect(r.status).toBe(401);
    expect(await r.text()).not.toContain('Juniper');
  } finally {
    await onlyA.close();
  }
});
it('dropping a relay cuts off every grant its clients hold, nyx and chart:read included, and their refresh tokens (#1488)', async () => {
  const second = 'https://relay-two.example.org/oauth/nyx';
  const both = await startAuth(db, { relayCallback: `${callback},${second}` });
  const held: Record<string, { tok: string; rt: string; client: string }> = {};
  try {
    for (const [name, relay, scope] of [['a-nyx', callback, 'nyx'], ['b-nyx', second, 'nyx'], ['b-chart', second, 'chart:read']] as const) {
      const g = await connect(both, 'ben', password, { scope, client: await register(both, relay, 'Memory'), redirect: relay });
      expect(g.tok.json.access_token, name).toBeTruthy();
      held[name] = { tok: g.tok.json.access_token, rt: g.tok.json.refresh_token, client: g.clientId };
    }
  } finally {
    await both.close();
  }
  const onlyA = await startAuth(db, { relayCallback: callback });
  try {
    const tools = (token: string) => fetch(onlyA.base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const refresh = (h: { rt: string; client: string }) => tokenPost(onlyA, { grant_type: 'refresh_token', refresh_token: h.rt, client_id: h.client });
    // the relay still listed keeps working
    expect((await tools(held['a-nyx'].tok)).status).toBe(200);
    expect((await refresh(held['a-nyx'])).status).toBe(200);
    // the dropped relay's clients get nothing, whatever the scope
    for (const name of ['b-nyx', 'b-chart']) {
      const r = await tools(held[name].tok);
      expect(r.status, name).toBe(401);
      expect(await r.text(), name).not.toContain('Juniper');
      const t = await refresh(held[name]);
      expect(t.json.error, name).toBe('invalid_grant');
      expect(t.json.access_token, name).toBeUndefined();
    }
  } finally {
    await onlyA.close();
  }
  // refused before anything rotated: with the relay listed again, the same refresh token still works
  const again = await startAuth(db, { relayCallback: `${callback},${second}` });
  try {
    const t = await tokenPost(again, { grant_type: 'refresh_token', refresh_token: held['b-nyx'].rt, client_id: held['b-nyx'].client });
    expect(t.status).toBe(200);
    expect(t.json.access_token).toBeTruthy();
  } finally {
    await again.close();
  }
});
it('a pages:read token from a client that is not a relay client is 403 insufficient_scope at /mcp while hosted relay access is off', async () => {
  const loopback = 'http://127.0.0.1:43998/callback';
  const token = (await connect(auth, 'ben', password, { scope: 'pages:read', client: await register(auth, loopback, 'Local reader'), redirect: loopback })).tok.json.access_token;
  expect(token).toBeTruthy();
  const off = await startAuth(db, {});
  try {
    const r = await fetch(off.base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(r.status).toBe(403);
    expect(r.headers.get('www-authenticate')).toContain('insufficient_scope');
  } finally {
    await off.close();
  }
});
it('one client may name at most one relay callback, so dropping a relay cannot be dodged by a client registered for both', async () => {
  const second = 'https://relay-two.example.org/oauth/nyx';
  const both = await startAuth(db, { relayCallback: `${callback},${second}` });
  try {
    const r = await fetch(both.base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [second, callback], token_endpoint_auth_method: 'none', client_name: 'Memory' }) });
    expect(r.status).toBe(400);
  } finally {
    await both.close();
  }
});
it('refuses to start when any listed relay callback is not an exact https address', async () => {
  for (const list of [`${callback},http://relay-two.example.org/oauth/nyx`, `${callback},https://relay-two.example.org/oauth/nyx?x=1`, `${callback},not a url`, ',', ' , '])
    await expect(startAuth(db, { relayCallback: list }), list).rejects.toThrow(/NYX_RELAY_CALLBACK/);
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
it('turns the relay\'s grants away from /mcp while hosted relay access is off, whatever their scope (#1488), and leaves scope nyx alone for other clients', async () => {
  const token = (await grant()).tok.json.access_token;
  const viaRelay = (await connect(auth, 'ben', password, { client: await register(auth, callback, 'Direct'), redirect: callback })).tok.json.access_token;
  const loopback = 'http://127.0.0.1:43999/callback';
  const full = (await connect(auth, 'ben', password, { client: await register(auth, loopback, 'Local'), redirect: loopback })).tok.json.access_token;
  const off = await startAuth(db, {});
  try {
    expect((await mcpTools(token)).status).toBe(200);
    for (const t of [token, viaRelay]) {
      const r = await fetch(off.base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + t },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      expect(r.status).toBe(401);
      expect(await r.text()).not.toContain('Juniper');
    }
    expect((await mcpCall(off, full, 'nyx_search', { q: 'juniper' })).status).toBe(200);
  } finally {
    await off.close();
  }
});
