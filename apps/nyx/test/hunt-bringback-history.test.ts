import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, PAST, FUTURE, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';
import { runTool, nyxPropose, nyxReview } from '../src/tools.ts';

let db: TestDb; let w: World; let api: Api; let ana: Client; let ben: Client;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben');
});
afterAll(async () => { await api.close(); await db.drop(); });

const vrow = async (id: string, v: number) => (await db.admin.query(
  'select kind, via, suggested_by, approved_by, self_approved, brought_back_from from nyx.page_versions where page_id = $1 and version = $2', [id, v])).rows[0];

/** Ben suggests a new body (same source as the page), Ana approves it. */
async function suggestAndApprove(id: string, base: number, body: string) {
  const p = await ben.post('/api/proposals', { page_id: id, base_version: base, changes: { body }, reason: 'fix', source: { text: 'handbook', date: PAST } });
  expect(p.status).toBe(201);
  const d = await ana.post(`/api/proposals/${p.json.proposal.id}/decide`, { decision: 'approve', revision: 1 });
  expect(d.status).toBe(200);
}

describe('bring back a version whose words the page already has again (only the review date differs)', () => {
  it('never rewrites the history row of the version the page is at now', async () => {
    const id = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Glaze mix', body: 'A', review_by: FUTURE });
    await suggestAndApprove(id, 1, 'B');
    await suggestAndApprove(id, 2, 'A');
    const before = await vrow(id, 3);
    expect(before).toMatchObject({ kind: 'merge', via: 'proposal', suggested_by: w.ben, approved_by: w.ana, self_approved: false, brought_back_from: null });
    const r = await ana.post(`/api/pages/${id}/versions/1/bring-back`, { base_version: 3 });
    const after = await vrow(id, 3);
    expect({ status: r.status, newVersion: r.json?.page?.version ?? null, v3: after }).toEqual({
      status: r.status, newVersion: r.status === 200 ? 4 : null, v3: before,
    });
  });
});

describe('approving a suggestion (from Claude) that changes no words', () => {
  it('never rewrites the history row of the version the page is at now', async () => {
    const id = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Wedging', body: 'A', review_by: FUTURE });
    await suggestAndApprove(id, 1, 'B');
    const before = await vrow(id, 2);
    expect(before).toMatchObject({ kind: 'merge', suggested_by: w.ben, approved_by: w.ana });
    const p = await runTool(db.app, w.ana, (c) => nyxPropose(c, w.ana, { place: 'team', page_id: id, reason: 'still right', source: 'handbook', source_date: PAST }));
    const pid = p.text.match(/Proposal ([0-9a-f-]{36})/)?.[1];
    const m = pid ? await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: pid, decision: 'merge' })) : null;
    const after = await vrow(id, 2);
    expect({ merge: m?.text ?? null, v2: after }).toEqual({ merge: m?.text ?? null, v2: before });
  });
});
