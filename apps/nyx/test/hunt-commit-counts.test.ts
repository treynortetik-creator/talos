// Proof: a commit's result credits itself with pages an earlier import (or an edit) already handled, so it reports pages created that it never wrote.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { SAMPLE, cleanScratch, scratch, uploadZip, zipOf } from './import-helpers.ts';

let db: TestDb; let w: World; let api: Api;
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); api = await startApi(db, { imports: { dir: scratch() } }); });
afterAll(async () => { await api.close(); cleanScratch(); await db.drop(); });

it('the same folder uploaded twice and both committed: the second commit says it created nothing', async () => {
  const c = await new Client(api).signIn('ben');
  const zip = zipOf(SAMPLE);
  const one = (await uploadZip(c, api, zip)).json.import;
  const two = (await uploadZip(c, api, zip)).json.import; // e.g. once from the web, once through Claude
  expect(one.counts.new).toBe(5); expect(two.counts.new).toBe(5);
  const r1 = (await c.post(`/api/imports/${one.id}/commit`)).json.import;
  expect(r1.result.created).toBe(5);
  const before = (await db.admin.query('select count(*)::int as n from nyx.pages where owner_user = $1', [w.ben])).rows[0].n;
  const r2 = (await c.post(`/api/imports/${two.id}/commit`)).json.import;
  const after = (await db.admin.query('select count(*)::int as n from nyx.pages where owner_user = $1', [w.ben])).rows[0].n;
  expect(after).toBe(before); // nothing was written (correct)
  // ...but the answer claimed 5 pages were created and 0 were already there
  expect(r2.result).toMatchObject({ created: 0, unchanged: 5 });
});
