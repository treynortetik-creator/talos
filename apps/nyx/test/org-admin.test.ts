import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Server } from 'node:net';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createTestDb, addPage, type TestDb } from './helpers.ts';
import { createOrgAdmin } from '../src/org-admin.ts';
import { sessionUser, startSession } from '../src/session.ts';
import { sha256 } from '../src/deps.ts';

let db: TestDb, srv: ReturnType<typeof createOrgAdmin>, base: string;
const owner = generateKeyPairSync('ed25519'),
  admin = generateKeyPairSync('ed25519');
const token = randomBytes(32).toString('hex'),
  reader = randomBytes(32).toString('hex');
const membership = randomUUID();
const member = {
  membership,
  issuer: 'https://id.example.com',
  subject: 'worker',
  name: 'Worker',
  revision: 1,
  teams: [],
  status: 'active',
};
beforeAll(async () => {
  db = await createTestDb();
  srv = createOrgAdmin(db.admin, {
    org: 'example',
    issuer: member.issuer,
    ownerKey: owner.publicKey,
    clients: [
      { id: 'service', hash: sha256(token).toString('hex'), scopes: ['sync', 'suspend', 'end-sessions', 'export'] },
      { id: 'reporter', hash: sha256(reader).toString('hex'), scopes: ['audit', 'usage'] },
    ],
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + (srv.address() as { port: number }).port;
});
afterAll(async () => {
  srv?.close();
  await db?.drop();
});
const call = (op: string, body?: unknown, key = token, org = 'example') =>
  fetch(base + '/internal/org/' + org + '/' + op, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

it('enforces deployment and scope, revokes once and separates usage from retained text', async () => {
  expect((await call('sync', member, 'invalid')).status).toBe(401);
  expect((await call('sync', member, reader)).status).toBe(403);
  expect((await call('sync', member, token, 'another')).status).toBe(403);
  const response = await call('sync', member);
  expect(response.status).toBe(200);
  const { user_id } = await response.json();
  await addPage(db, { place: 'mine', owner: user_id, title: 'Sensitive draft' });
  await db.admin.query("insert into nyx.open_items(owner_user,text) values($1,'Retained item')", [user_id]);
  await db.admin.query("insert into nyx.audit_log(user_id,action,detail) values($1,'page_read',$2)", [
    user_id,
    { title: 'Sensitive draft' },
  ]);
  const sid = await startSession(db.app, user_id);
  const end = { membership, request_id: randomUUID() };
  expect((await call('end-sessions', end)).status).toBe(200);
  expect(await sessionUser(db.app, sid!)).toBeNull();
  const newSession = await startSession(db.app, user_id);
  expect((await call('end-sessions', end)).status).toBe(200);
  expect(await sessionUser(db.app, newSession!)).toBe(user_id);
  expect((await call('suspend', { ...member, status: 'suspended', revision: 2 })).status).toBe(200);
  expect(await sessionUser(db.app, newSession!)).toBeNull();
  expect((await call('sync', { ...member, status: 'departed', revision: 3 })).status).toBe(200);
  const hire = { ...member, membership: randomUUID() };
  const hired = await call('sync', hire);
  expect(hired.status).toBe(200);
  const replacement = (await hired.json()).user_id;
  await db.admin.query("insert into nyx.open_items(owner_user,text) values($1,'New private item')", [replacement]);
  const usage = await call('usage', undefined, reader);
  expect(usage.status).toBe(200);
  const report = await usage.json();
  expect(JSON.stringify(report)).not.toContain('Sensitive draft');
  expect(report.rows.find((r: { membership: string }) => r.membership === membership).actions).toBeGreaterThan(0);
  expect(report.rows.find((r: { membership: string }) => r.membership === hire.membership).actions).toBe(0);
  const activity = await (await call('audit?feed=activity', undefined, reader)).text();
  expect(activity).toContain('page_read');
  expect(activity).not.toContain('Sensitive draft');
  const request_id = randomUUID(),
    expires = Math.floor(Date.now() / 1000) + 60;
  const message = Buffer.from(JSON.stringify(['head-museum-export', 'example', membership, request_id, expires]));
  const proof = (key: typeof owner.privateKey) => ({
    membership,
    request_id,
    expires,
    signature: sign(null, message, key).toString('base64url'),
  });
  expect((await call('export', proof(admin.privateKey))).status).toBe(403);
  const approved = await call('export', proof(owner.privateKey));
  expect(approved.status).toBe(200);
  const archive = await approved.text();
  expect(archive).toContain('Sensitive draft');
  expect(archive).toContain('Retained item');
  expect(archive).not.toContain('New private item');
  expect((await call('export', proof(owner.privateKey))).status).toBe(409);
  const audit = await (await call('audit', undefined, reader)).text();
  expect(audit).toContain(request_id);
  expect(audit).toContain('owner_key_fingerprint');
  expect(audit).not.toContain('Sensitive draft');
});

it('requires an explicit opt-in to listen for admin HTTP outside loopback', async () => {
  const listen = vi.spyOn(Server.prototype, 'listen').mockReturnThis();
  try {
    vi.stubEnv('NYX_ORG_ADMIN_HOST', '0.0.0.0');
    vi.stubEnv('NYX_ORG_ADMIN_ALLOW_NON_LOOPBACK', undefined);
    vi.stubEnv('NYX_ORG_ADMIN_DATABASE_URL', db.appUrl);
    vi.stubEnv('NYX_ORG_ID', 'example');
    vi.stubEnv('NYX_OIDC_ISSUER', member.issuer);
    vi.stubEnv('NYX_EXPORT_OWNER_PUBLIC_KEY', owner.publicKey.export({ type: 'spki', format: 'pem' }).toString());
    vi.stubEnv('NYX_ORG_ADMIN_CLIENTS', JSON.stringify([{ id: 'reader', hash: sha256(reader).toString('hex'), scopes: ['audit'] }]));
    await expect(import('../src/org-admin-cli.ts')).rejects.toThrow('NYX_ORG_ADMIN_ALLOW_NON_LOOPBACK');
    expect(listen).not.toHaveBeenCalled();
  } finally {
    listen.mockRestore();
    vi.unstubAllEnvs();
  }
});
