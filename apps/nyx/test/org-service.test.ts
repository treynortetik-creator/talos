import { readFileSync } from 'node:fs';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect, it } from 'vitest';
import { createTestDb } from './helpers.ts';
import { createOrgAdmin } from '../src/org-admin.ts';
import { sha256 } from '../src/deps.ts';

it('retries a failed suspension atomically with the documented service privileges', async () => {
  const db = await createTestDb();
  const role = 'test_service_' + randomBytes(8).toString('hex');
  const password = randomBytes(32).toString('hex');
  const url = new URL(db.appUrl);
  url.username = role;
  url.password = password;
  const service = new pg.Pool({ connectionString: url.href });
  const issuer = 'https://id.example.com';
  const server = createOrgAdmin(service, {
    org: 'example',
    issuer,
    ownerKey: generateKeyPairSync('ed25519').publicKey,
    clients: [{ id: 'talos', hash: sha256(password).toString('hex'), scopes: ['sync', 'suspend'] }],
  });
  try {
    await db.admin.query(`create role ${role} login bypassrls password '${password}'`);
    const guide = readFileSync(new URL('../ORG.md', import.meta.url), 'utf8');
    const grants = guide.split('```sql\n')[1].split('```')[0].replaceAll('nyx_org_service', role);
    await db.admin.query(grants);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address() as { port: number };
    const send = (op: string, body: unknown) =>
      fetch(`http://127.0.0.1:${address.port}/internal/org/example/${op}`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + password, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const member = {
      membership: randomUUID(),
      issuer,
      subject: 'worker',
      name: 'Worker',
      revision: 1,
      status: 'active',
      teams: [],
    };
    expect((await send('sync', member)).status).toBe(200);
    const suspension = { ...member, revision: 2, status: 'suspended' };
    await db.admin.query(`revoke insert on nyx_org.events from ${role}`);
    expect((await send('suspend', suspension)).status).toBe(503);
    expect((await db.admin.query('select status from nyx_org.members')).rows[0].status).toBe('active');
    await db.admin.query(`grant insert on nyx_org.events to ${role}`);
    expect((await send('suspend', suspension)).status).toBe(200);
    expect((await send('suspend', suspension)).status).toBe(200);
    expect((await db.admin.query("select id from nyx_org.events where operation='suspended'")).rowCount).toBe(1);
  } finally {
    server.close();
    await service.end();
    await db.admin.query(`drop owned by ${role}`);
    await db.admin.query(`drop role ${role}`);
    await db.drop();
  }
});
