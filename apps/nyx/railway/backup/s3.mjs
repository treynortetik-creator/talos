// A minimal S3-compatible PUT (Signature Version 4, path-style, payload not signed). No dependency. Used only when NYX_BACKUP_S3_* is set.
import { createHash, createHmac } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { Readable } from 'node:stream';

const hmac = (k, s) => createHmac('sha256', k).update(s).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function s3FromEnv(env) {
  const names = ['ENDPOINT', 'BUCKET', 'REGION', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'];
  const set = names.filter((n) => env[`NYX_BACKUP_S3_${n}`]);
  if (!set.length) return null;
  const missing = names.filter((n) => !env[`NYX_BACKUP_S3_${n}`]);
  if (missing.length) throw new Error(`NYX_BACKUP_S3_* is partly set; missing: ${missing.map((n) => `NYX_BACKUP_S3_${n}`).join(', ')}`);
  return { endpoint: env.NYX_BACKUP_S3_ENDPOINT.replace(/\/+$/, ''), bucket: env.NYX_BACKUP_S3_BUCKET, region: env.NYX_BACKUP_S3_REGION,
    accessKeyId: env.NYX_BACKUP_S3_ACCESS_KEY_ID, secretAccessKey: env.NYX_BACKUP_S3_SECRET_ACCESS_KEY, prefix: (env.NYX_BACKUP_S3_PREFIX ?? '').replace(/^\/+|\/+$/g, '') };
}

export async function s3Put(cfg, name, file, now = new Date()) {
  const key = cfg.prefix ? `${cfg.prefix}/${name}` : name;
  const url = new URL(`${cfg.endpoint}/${enc(cfg.bucket)}/${key.split('/').map(enc).join('/')}`);
  const amz = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amz.slice(0, 8);
  const size = statSync(file).size;
  const headers = { host: url.host, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': amz };
  const signedNames = Object.keys(headers).sort();
  // method, path, (no query), the signed headers each ending in a newline, a blank line, the signed header names, the payload marker
  const canonical = `PUT\n${url.pathname}\n\n${signedNames.map((h) => `${h}:${headers[h]}\n`).join('')}\n${signedNames.join(';')}\nUNSIGNED-PAYLOAD`;
  const scope = `${day}/${cfg.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amz, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  const sk = hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, day), cfg.region), 's3'), 'aws4_request');
  const sig = createHmac('sha256', sk).update(toSign).digest('hex');
  const res = await fetch(url, { method: 'PUT', duplex: 'half', body: Readable.toWeb(createReadStream(file)),
    headers: { ...headers, 'content-length': String(size), authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedNames.join(';')}, Signature=${sig}` }, signal: AbortSignal.timeout(30 * 60_000) });
  if (!res.ok) throw new Error(`bucket upload failed (HTTP ${res.status})`);
}
