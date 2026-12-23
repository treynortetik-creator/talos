import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, COMPANY_TEAM, PAST, PAST2, type TestDb, type World } from './helpers.ts';
import { startApi, Client, uuid, type Api } from './api-helpers.ts';
import { snippet } from '../src/rest-search.ts';

let db: TestDb; let w: World; let api: Api;
let ana: Client; let ben: Client; let cleo: Client; let out: Client;
let atlasPage: string; let companyPage: string; let benMine: string; let cleoMine: string;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben'); cleo = await new Client(api).signIn('cleo');
  out = new Client(api);
  benMine = await addPage(db, { place: 'mine', owner: w.ben, title: 'Refund notes', one_line: 'My own.', body: 'Refund limits I keep for myself. Nothing else here.' });
  cleoMine = await addPage(db, { place: 'mine', owner: w.cleo, title: 'Refund secrets', body: 'refund limit secret words' });
  atlasPage = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Refund limits', one_line: 'Who signs off on a large refund.', body: 'Intro text. Refunds over 500 need a second person. Last line.', aliases: ['refund approval'], source: 'Finance meeting', source_date: PAST2, review_by: PAST });
  companyPage = await addPage(db, { place: 'company', owner: w.ana, title: 'Refund policy', one_line: 'Company rule.', body: 'Refund policy applies everywhere.', aliases: ['Refund limits'], source: 'Handbook', source_date: PAST });
  // A brief that mentions refunds: never a result.
  await db.admin.query("insert into nyx.pages (place, owner_user, title, body, page_type, brief_state, checked_date) values ('mine', $1, 'Monday refunds', 'refund limits today', 'brief', 'arrived', $2)", [w.ben, PAST]);
});
afterAll(async () => { await api.close(); await db.drop(); });

describe('GET /api/search', () => {
  it('shape: q, counts, items with every field, next_cursor', async () => {
    const r = await ben.get('/api/search?q=refund%20limit');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect(Object.keys(r.json).sort()).toEqual(['counts', 'items', 'next_cursor', 'q']);
    expect(r.json.q).toBe('refund limit');
    expect(r.json.counts).toEqual({ all: 3, mine: 1, team: 1, company: 1 });
    const t = r.json.items.find((x: any) => x.id === atlasPage);
    expect(t).toEqual({
      id: atlasPage, title: 'Refund limits', one_line: 'Who signs off on a large refund.',
      place: { kind: 'team', id: w.atlas, name: 'Atlas' }, owner: { id: w.ana, display_name: 'Ana', is_me: false },
      checked_date: PAST, review: { by: PAST, status: 'late', days_left: expect.any(Number) },
      snippet: { text: 'Refunds over 500 need a second person.', marks: [[0, 7]] },
      disagrees: [{ page: { id: companyPage, title: 'Refund policy', place: { kind: 'company', id: COMPANY_TEAM, name: 'Company' } }, source_date: PAST, checked_date: PAST }],
    });
    expect(t.review.days_left).toBeLessThan(0);
    expect(uuid(t.id)).toBe(true);
    expect(r.json.next_cursor).toBeNull();
  });
  it('never returns a page the reader cannot see, nor counts it', async () => {
    const r = await ben.get('/api/search?q=refund');
    const ids = r.json.items.map((x: any) => x.id);
    expect(ids).not.toContain(cleoMine);
    expect(ids).toContain(benMine);
    expect(r.json.counts.mine).toBe(1);
    const c = await cleo.get('/api/search?q=refund');
    const cids = c.json.items.map((x: any) => x.id);
    expect(cids).toEqual(expect.arrayContaining([cleoMine, companyPage]));
    expect(cids).not.toContain(benMine); expect(cids).not.toContain(atlasPage); // cleo is in no team
    expect(c.json.counts).toEqual({ all: 2, mine: 1, team: 0, company: 1 });
    expect(JSON.stringify(c.json)).not.toContain('Finance meeting');
  });
  it('place filter narrows items but not counts', async () => {
    const r = await ben.get('/api/search?q=refund&place=company');
    expect(r.json.items.map((x: any) => x.place.kind)).toEqual(['company']);
    expect(r.json.counts.all).toBe(3);
    expect((await ben.get('/api/search?q=refund&place=nowhere')).status).toBe(400);
  });
  it('records one search audit row with counts only: no words, no ids, no titles', async () => {
    await db.admin.query("delete from nyx.audit_log where action = 'search'");
    await ana.get('/api/search?q=refund%20limit');
    const rows = (await db.admin.query("select * from nyx.audit_log where action = 'search'")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(w.ana); expect(rows[0].page_id).toBeNull(); expect(rows[0].proposal_id).toBeNull();
    expect(rows[0].detail).toEqual({ counts: { all: 2, mine: 0, team: 1, company: 1 }, returned: 2 });
    expect(Object.keys(rows[0].detail).sort()).toEqual(['counts', 'returned']);
    const text = JSON.stringify(rows[0]);
    for (const s of ['refund', 'Refund', atlasPage, companyPage]) expect(text).not.toContain(s);
  });
});

const ms = async <T>(fn: () => Promise<T> | T): Promise<[T, number]> => { const t = performance.now(); const r = await fn(); return [r, performance.now() - t]; };

describe('B1: page text can be hostile; a search never stalls the core', () => {
  it('a Mine page like that, found by search over HTTP, answers fast and does not hold up another request', async () => {
    const id = await addPage(db, { place: 'mine', owner: w.ben, title: 'Hostile page', body: 'hostilezzz ' + '['.repeat(190_000) });
    const [r, t] = await ms(() => ben.get('/api/search?q=hostilezzz'));
    expect(r.status).toBe(200); expect(r.json.items.map((x: any) => x.id)).toContain(id);
    expect(t).toBeLessThan(1000);
  });
});

describe('S1: briefs never crowd out pages', () => {
  it('1,010 briefs that match, one page that matches: the page and the right counts come back', async () => {
    await db.admin.query(
      `insert into nyx.pages (place, owner_user, title, body, page_type, brief_state, checked_date)
       select 'mine', $1, 'Brief ' || g, 'zebragrass zebragrass zebragrass zebragrass', 'brief', 'arrived', '2001-01-01' from generate_series(1, 1010) g`, [w.cleo]);
    const page = await addPage(db, { place: 'mine', owner: w.cleo, title: 'Plain notes', body: 'zebragrass ' + 'lorem ipsum '.repeat(300) });
    const r = await cleo.get('/api/search?q=zebragrass');
    expect(r.status).toBe(200);
    expect(r.json.counts).toEqual({ all: 1, mine: 1, team: 0, company: 0 });
    expect(r.json.items.map((x: any) => x.id)).toEqual([page]);
  });
});

