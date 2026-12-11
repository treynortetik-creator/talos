// File encryption for backups: AES-256-GCM in 1 MiB chunks, the key from scrypt(NYX_BACKUP_KEY, per-file salt).
// Every chunk is authenticated with its position and whether it is the last one, so a changed, reordered or CUT-SHORT file fails to decrypt
// instead of restoring part of a database.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

const MAGIC = Buffer.from('NYXB1\n');
const CHUNK = 1 << 20;
const TAG = 16;

export const keyOk = (key) => typeof key === 'string' && Buffer.byteLength(key) >= 32;

const derive = (key, salt) => {
  if (!keyOk(key)) throw new Error('NYX_BACKUP_KEY must be at least 32 bytes');
  return scryptSync(key, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
};
const nonce = (prefix, counter) => { const n = Buffer.alloc(12); prefix.copy(n, 0); n.writeBigUInt64BE(BigInt(counter), 4); return n; };
const aad = (counter, last) => Buffer.from(`${counter}:${last ? 1 : 0}`);

/** Async generator: plaintext chunks in, encrypted file bytes out. */
export async function* encrypt(source, key) {
  const salt = randomBytes(16), prefix = randomBytes(4), k = derive(key, salt);
  yield Buffer.concat([MAGIC, salt, prefix]);
  let counter = 0, buf = Buffer.alloc(0);
  const seal = (plain, last) => {
    const c = createCipheriv('aes-256-gcm', k, nonce(prefix, counter), { authTagLength: TAG });
    c.setAAD(aad(counter, last));
    const body = Buffer.concat([c.update(plain), c.final()]);
    const len = Buffer.alloc(4); len.writeUInt32BE(body.length + TAG);
    counter++;
    return Buffer.concat([len, body, c.getAuthTag()]);
  };
  for await (const part of source) {
    buf = Buffer.concat([buf, part]);
    while (buf.length > CHUNK) { yield seal(buf.subarray(0, CHUNK), false); buf = buf.subarray(CHUNK); }
  }
  yield seal(buf, true); // the last chunk always exists, even when empty
}

/** Async generator: encrypted file bytes in, plaintext out. Throws on any change, and on a file that ends before its last chunk. */
export async function* decrypt(source, key) {
  let buf = Buffer.alloc(0), head = null, k, counter = 0, done = false;
  const need = async (it, n) => { while (buf.length < n) { const r = await it.next(); if (r.done) return false; buf = Buffer.concat([buf, r.value]); } return true; };
  const it = source[Symbol.asyncIterator]();
  if (!(await need(it, MAGIC.length + 20))) throw new Error('not a Nyx backup (too short)');
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not a Nyx backup (bad header)');
  head = buf.subarray(MAGIC.length, MAGIC.length + 20); buf = buf.subarray(MAGIC.length + 20);
  const prefix = head.subarray(16, 20); k = derive(key, head.subarray(0, 16));
  while (true) {
    if (!(await need(it, 4))) throw new Error('backup is cut short (no final chunk)');
    const len = buf.readUInt32BE(0);
    if (len < TAG || len > CHUNK + TAG) throw new Error('backup is damaged (bad chunk length)');
    if (!(await need(it, 4 + len))) throw new Error('backup is cut short (partial chunk)');
    const body = buf.subarray(4, 4 + len - TAG), tag = buf.subarray(4 + len - TAG, 4 + len);
    buf = buf.subarray(4 + len);
    const last = !(await need(it, 1)); // nothing after this chunk: it must be the one marked last
    let plain;
    try {
      const d = createDecipheriv('aes-256-gcm', k, nonce(prefix, counter), { authTagLength: TAG });
      d.setAAD(aad(counter, last)); d.setAuthTag(tag);
      plain = Buffer.concat([d.update(body), d.final()]);
    } catch { throw new Error('backup cannot be decrypted: wrong key, or the file was changed or cut short'); }
    counter++;
    yield plain;
    if (last) { done = true; break; }
  }
  if (!done) throw new Error('backup is cut short');
}
