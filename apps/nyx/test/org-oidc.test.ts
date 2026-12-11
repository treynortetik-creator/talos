import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addPage, createTestDb, type TestDb } from './helpers.ts';
import { startStub, type Stub } from './oidc-stub.ts';
import { Browser, PUBLIC, connect, mcpCall, type Auth } from './oauth-helpers.ts';
import { applyRoster } from '../src/org-roster.ts';
import { createNyxServer } from '../src/server.ts';

let db: TestDb, stub: Stub, server: ReturnType<typeof createNyxServer>, browser: Browser;
beforeAll(async () => {
  db = await createTestDb();
  stub = await startStub();
  server = createNyxServer({
    pool: db.app,
    publicUrl: PUBLIC,
    oidc: {
      org: 'example',
      issuer: stub.url,
      clientId: stub.clientId,
      clientSecret: stub.clientSecret,
    },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  browser = new Browser('http://127.0.0.1:' + (server.address() as { port: number }).port);
});
afterAll(async () => {
  server?.close();
  await stub?.close();
  await db?.drop();
});

it('binds the verified issuer and subject to an active roster record without email', async () => {
  const login = async (subject: string) => {
    const start = await browser.get('/auth/oidc');
    expect(start.status).toBe(302);
    const params = new URL(start.location!).searchParams;
    stub.expect = { challenge: params.get('code_challenge')!, nonce: params.get('nonce')! };
    stub.next = { claims: { sub: subject, email: undefined, email_verified: undefined } };
    return browser.get('/auth/oidc/callback?code=test&state=' + params.get('state'));
  };
  expect((await login('worker')).location).toContain('not_allowed');
  const m = {
    membership: randomUUID(),
    status: 'active' as const,
    revision: 1,
    name: 'Worker',
    teams: [],
    issuer: stub.url,
    subject: 'worker',
  };
  const uid = await applyRoster(db.admin, 'example', m);
  expect((await login('imposter')).location).toContain('not_allowed');
  expect((await login('worker')).location).toBe('/');
  expect((await browser.get('/api/me')).status).toBe(200);
  const pageId = await addPage(db, { place: 'mine', owner: uid, title: 'Retained record' });
  const paths = [`/api/pages/${pageId}`, `/api/pages/${pageId}/versions`, '/api/graph', '/api/search?q=Retained'];
  for (const path of paths) expect((await browser.get(path)).status, path).toBe(200);
  const a = { base: browser.base } as Auth;
  const grant = await connect(a, '', '', { browser });
  expect(grant.tok.status).toBe(200);
  const direct = () => mcpCall(a, grant.tok.json.access_token);
  expect((await direct()).status).toBe(200);
  const queued = (
    await db.admin.query("insert into nyx.imports(user_id,place,state) values($1,'mine','previewed') returning id", [
      uid,
    ])
  ).rows[0].id;
  await applyRoster(db.admin, 'example', { ...m, status: 'suspended', revision: 2 });
  expect((await browser.get('/api/me')).status).toBe(401);
  for (const path of paths) {
    const denied = await browser.get(path);
    expect(denied.status, path).toBe(401);
    expect(denied.text).not.toContain('Retained record');
    expect(denied.headers.get('cache-control')).toContain('no-store');
  }
  expect((await login('worker')).location).toContain('not_allowed');
  expect((await direct()).status).toBe(401);
  await applyRoster(db.admin, 'example', { ...m, revision: 3 });
  expect((await direct()).status).toBe(401);
  expect((await db.admin.query('select state from nyx.imports where id=$1', [queued])).rows[0].state).toBe('cancelled');
  expect((await browser.post('/auth/password', {})).status).toBe(404);
});
