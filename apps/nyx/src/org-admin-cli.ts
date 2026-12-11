import { createPublicKey } from 'node:crypto';
import { isIP } from 'node:net';
import { isLoopbackPeer } from './http.ts';
import { makePool } from './db.ts';
import { createOrgAdmin, serviceClients } from './org-admin.ts';

function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error(key + ' is required');
  return value;
}
const host = process.env.NYX_ORG_ADMIN_HOST ?? '127.0.0.1';
if (!(isIP(host) && isLoopbackPeer(host)) && process.env.NYX_ORG_ADMIN_ALLOW_NON_LOOPBACK !== '1') {
  throw new Error('A non-loopback admin host requires NYX_ORG_ADMIN_ALLOW_NON_LOOPBACK=1');
}
const pool = makePool(required('NYX_ORG_ADMIN_DATABASE_URL'));
const server = createOrgAdmin(pool, {
  org: required('NYX_ORG_ID'),
  issuer: required('NYX_OIDC_ISSUER'),
  ownerKey: createPublicKey(required('NYX_EXPORT_OWNER_PUBLIC_KEY')),
  clients: serviceClients.parse(JSON.parse(required('NYX_ORG_ADMIN_CLIENTS'))),
});
server.listen(Number(process.env.NYX_ORG_ADMIN_PORT ?? 3940), host);
