import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, seedWorld, type TestDb } from './helpers.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApi, type Api } from './api-helpers.ts';

let db: TestDb; let api: Api;
const KEY = 'edge-key-for-this-test';
beforeAll(async () => { db = await createTestDb(); await seedWorld(db); api = await startApi(db, { edgeKey: KEY, clock: { now: () => 1_000_000 }, imports: { dir: mkdtempSync(join(tmpdir(), 'up-')) } }); });
afterAll(async () => { await api.close(); await db.drop(); });

describe('wrong upload tokens are counted per edge address', () => {
  it('ten wrong tokens from one address slow that address; another address is still answered normally', async () => {
    const post = (ip: string, i: number) => fetch(`${api.base}/upload/import/guess${i}`, { method: 'POST', headers: { 'nyx-edge-key': KEY, 'nyx-client-ip': ip } }).then((r) => r.status);
    const a: number[] = [];
    for (let i = 0; i < 12; i++) a.push(await post('203.0.113.1', i));
    expect(a.slice(0, 10).every((c) => c === 403)).toBe(true);
    expect(a.slice(10).every((c) => c === 429)).toBe(true);
    expect(await post('203.0.113.2', 0)).toBe(403);
  });
  it('two addresses in one IPv6 /64 share the budget', async () => {
    const post = (ip: string, i: number) => fetch(`${api.base}/upload/import/guess${i}`, { method: 'POST', headers: { 'nyx-edge-key': KEY, 'nyx-client-ip': ip } }).then((r) => r.status);
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push(await post(i % 2 ? '2001:db8:9:9::1' : '2001:DB8:9:9:aaaa::2', i));
    expect(codes.slice(10).every((c) => c === 429)).toBe(true);
  });
});
