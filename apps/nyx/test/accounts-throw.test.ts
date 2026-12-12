import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type http from 'node:http';
import { createAccounts } from '../src/accounts.ts';
import type { Deps } from '../src/deps.ts';

const ORIGIN = 'http://127.0.0.1:43940';
const KEY = 'edge-key-for-this-test';
const ADDR = '203.0.113.9';
/** A pool that is down: every checkout throws. */
const downPool = { connect: () => Promise.reject(new Error('db down')) };
const deps = () => ({ origin: ORIGIN, edgeKey: KEY, pool: downPool, clock: { now: () => 1_000_000 }, session: { name: 'nyx_dev' } }) as unknown as Deps;
const post = (form: Record<string, string>) => {
  const req = Object.assign(Readable.from([Buffer.from(new URLSearchParams(form).toString())]), {
    method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', 'nyx-edge-key': KEY, 'nyx-client-ip': ADDR },
  });
  return req as unknown as http.IncomingMessage;
};
const res = () => ({ writeHead() { return this; }, end() {}, setHeader() {} }) as unknown as http.ServerResponse;
const SECRET = 'Q'.repeat(43);

describe('a try that dies on a server error is given back', () => {
  it('password sign-in: eight tries while the database is down leave the name with no delay', async () => {
    const a = createAccounts(deps());
    for (let i = 0; i < 8; i++) await expect(a.passwordPost(post({ username: 'ana', password: 'right right right right' }), res())).rejects.toThrow('db down');
    expect(a.limiter.enter('ana', ADDR)).toBe(true);
  });
  it('set-password and check-link: the same for a link', async () => {
    const a = createAccounts(deps());
    for (let i = 0; i < 8; i++) {
      await expect(a.setPasswordPost(post({ secret: SECRET, password: 'a long enough password 123' }), res())).rejects.toThrow();
      await expect(a.checkLinkPost(post({ secret: SECRET }), res())).rejects.toThrow('db down');
    }
    const key = [...(a.limiter as any).keys.values()][0];
    expect(key === undefined || key.fails === 0).toBe(true);
  });
});
