import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, COMPANY_TEAM, PAST, PAST2, type TestDb, type World } from './helpers.ts';
import { startApi, Client, uuid, type Api } from './api-helpers.ts';
import { snippet } from '../src/rest-search.ts';
import { nyxSearch, runTool } from '../src/tools.ts';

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
  it('snippet: the best sentence, marks are [start,end) offsets into text', () => {
    const s = snippet('Intro text. Refunds over 500 need a second person. Last line.', '', 'refund limit');
    expect(s.text).toBe('Refunds over 500 need a second person.');
    expect(s.marks).toEqual([[0, 7]]);
    expect(s.marks.map(([a, b]) => s.text.slice(a, b))).toEqual(['Refunds']);
    const long = snippet('x '.repeat(300) + 'refund here', '', 'refund');
    expect(long.text.length).toBeLessThanOrEqual(240);
    expect(long.marks.length).toBe(1);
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
  it('briefs are never results', async () => {
    const r = await ben.get('/api/search?q=refunds%20today');
    expect(r.json.items.map((x: any) => x.title)).not.toContain('Monday refunds');
  });
  it('place filter narrows items but not counts', async () => {
    const r = await ben.get('/api/search?q=refund&place=company');
    expect(r.json.items.map((x: any) => x.place.kind)).toEqual(['company']);
    expect(r.json.counts.all).toBe(3);
    expect((await ben.get('/api/search?q=refund&place=nowhere')).status).toBe(400);
  });
  it('limit and cursor page through; a bad or foreign cursor is 400; limit over 100 is 400', async () => {
    const a = await ben.get('/api/search?q=refund&limit=2');
    expect(a.json.items).toHaveLength(2); expect(a.json.next_cursor).toBeTruthy();
    const b = await ben.get(`/api/search?q=refund&limit=2&cursor=${a.json.next_cursor}`);
    expect(b.json.items).toHaveLength(1); expect(b.json.next_cursor).toBeNull();
    expect(new Set([...a.json.items, ...b.json.items].map((x: any) => x.id)).size).toBe(3);
    expect((await ben.get('/api/search?q=refund&limit=2&cursor=garbage')).status).toBe(400);
    expect((await ben.get(`/api/search?q=other&limit=2&cursor=${a.json.next_cursor}`)).status).toBe(400);
    expect((await ben.get('/api/search?q=refund&limit=101')).status).toBe(400);
  });
  it('422 for a missing, empty or too long q, with fields[]', async () => {
    for (const p of ['', '?q=', '?q=%20%20', `?q=${'a'.repeat(201)}`]) {
      const r = await ben.get(`/api/search${p}`);
      expect(r.status, p).toBe(422);
      expect(r.json.error.code).toBe('validation_failed'); expect(r.json.error.fields[0].field).toBe('q');
    }
    expect((await ben.get(`/api/search?q=${'a'.repeat(200)}`)).status).toBe(200);
  });
  it('401 signed out, and a bearer on /api is refused', async () => {
    const r = await out.get('/api/search?q=refund');
    expect(r.status).toBe(401); expect(r.json.error.code).toBe('unauthenticated');
    const t = (await fetch(`${api.base}/dev/token?user=ben&scope=nyx`)).status;
    expect(t).toBe(200);
    const tok = (await (await fetch(`${api.base}/dev/token?user=ben&scope=nyx`)).json()).token;
    expect((await out.get('/api/search?q=refund', { headers: { authorization: `Bearer ${tok}` } })).status).toBe(401);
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
  it('a refused search writes no audit row', async () => {
    await db.admin.query("delete from nyx.audit_log where action = 'search'");
    await ana.get('/api/search?q=');
    expect((await db.admin.query("select 1 from nyx.audit_log where action = 'search'")).rowCount).toBe(0);
  });
  it('the search code behind it still returns the same ranking for the same call', async () => {
    const r = await ana.get('/api/search?q=refund%20limits');
    expect(r.json.items[0].title).toBe('Refund limits'); // exact title first
  });
});

const ms = async <T>(fn: () => Promise<T> | T): Promise<[T, number]> => { const t = performance.now(); const r = await fn(); return [r, performance.now() - t]; };

describe('B1: page text can be hostile; a search never stalls the core', () => {
  const ugly: [string, string][] = [
    ['200 KB of [', '['.repeat(200_000)],
    ['[[ then 200 KB of letters', '[[' + 'a'.repeat(200_000)],
    ['[[a| repeated', '[[a|'.repeat(50_000)],
    ['[x]( repeated', '[x]('.repeat(60_000)],
    ['![ repeated', '!['.repeat(100_000)],
    ['``` repeated', '```'.repeat(60_000)],
    ['] and [ mixed', '][['.repeat(60_000)],
    ['no sentence end, spaces', 'a '.repeat(100_000)],
    ['dots and newlines', '.\n'.repeat(100_000)],
  ];
  for (const [name, body] of ugly) {
    it(`snippet on ${name} takes under 100 ms`, async () => {
      const [r, t] = await ms(() => snippet('refund ' + body, 'one line', 'refund'));
      expect(t).toBeLessThan(100);
      expect(r.text.length).toBeLessThanOrEqual(240);
    });
  }
  it('a Mine page like that, found by search over HTTP, answers fast and does not hold up another request', async () => {
    const id = await addPage(db, { place: 'mine', owner: w.ben, title: 'Hostile page', body: 'hostilezzz ' + '['.repeat(190_000) });
    const [r, t] = await ms(() => ben.get('/api/search?q=hostilezzz'));
    expect(r.status).toBe(200); expect(r.json.items.map((x: any) => x.id)).toContain(id);
    expect(t).toBeLessThan(1000);
  });
  it('markdown is still stripped from the chosen sentence', () => {
    const s = snippet('Intro. See [[Refund policy|the policy]] and **bold** `code` [a link](https://example.com/x) for refund details.', '', 'refund');
    expect(s.text).toBe('See the policy and bold code a link for refund details.');
    expect(s.marks.map(([a, b]) => s.text.slice(a, b))).toEqual(['refund']);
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

describe('S2: REST orders results exactly like nyx_search', () => {
  const idsFromMcp = (text: string) => [...text.matchAll(/^- ([0-9a-f-]{36}) \|/gm)].map((m) => m[1]);
  beforeAll(async () => {
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Kiwi rules', one_line: 'kiwi kiwi', body: 'kiwi kiwi kiwi kiwi', checked_date: PAST2 });
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Kiwi plan', body: 'kiwi plan words', checked_date: PAST2 });
    await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Kiwi rules', body: 'kiwi', source: 'h', source_date: PAST, checked_date: PAST });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Kiwi policy', aliases: ['Kiwi plan'], body: 'kiwi policy', source: 'h', source_date: PAST, checked_date: PAST });
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Kiwi extra one', body: 'kiwi' });
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Kiwi extra two', body: 'kiwi kiwi' });
  });
  const queries = ['kiwi', 'kiwi rules', 'kiwi plan', 'kiwi policy', 'Kiwi Rules', 'kiwi -plan', 'kiwi or zebra'];
  for (const place of [null, 'mine', 'team', 'company']) {
    it(`same ids in the same order as nyx_search, place ${place ?? 'unset'}`, async () => {
      for (const q of queries) {
        const mcp = idsFromMcp((await runTool(db.app, w.ben, (c) => nyxSearch(c, w.ben, place ? { q, place } : { q }))).text);
        const rest = (await ben.get(`/api/search?q=${encodeURIComponent(q)}${place ? `&place=${place}` : ''}`)).json.items.map((x: any) => x.id);
        expect(rest, `${q} / ${place}`).toEqual(mcp);
      }
    });
  }
  it('with a place the Mine tab is not demoted by a team page it does not show', async () => {
    const r = await ben.get('/api/search?q=kiwi%20rules&place=mine');
    expect(r.json.items[0].title).toBe('Kiwi rules');
  });
});

describe('S3: crafted pages cannot make ranking slow', () => {
  it('about 1,000 Mine pages with clashing aliases: a search stays under 250 ms', async () => {
    await addPage(db, { place: 'company', owner: w.ana, title: 'Quokka handbook', body: 'quokka', source: 'h', source_date: PAST });
    await db.admin.query(
      `insert into nyx.pages (place, owner_user, title, one_line, body, aliases, checked_date)
       select 'mine', $1, 'Quokka note ' || g, '', 'quokka ' || repeat('quokka ', (g % 7)), case when g % 2 = 0 then array['Quokka handbook'] else '{}'::text[] end, '2001-01-01' from generate_series(1, 1000) g`, [w.cleo]);
    await cleo.get('/api/search?q=quokka'); // warm up
    const [r, t] = await ms(() => cleo.get('/api/search?q=quokka&limit=100'));
    expect(r.status).toBe(200); expect(r.json.items).toHaveLength(100); expect(r.json.counts.mine).toBe(1000);
    expect(t).toBeLessThan(250);
  });
});

describe('nits', () => {
  it('the 200-character limit counts code points of the trimmed q', async () => {
    expect((await ben.get(`/api/search?q=${encodeURIComponent('  ' + 'a'.repeat(199) + '  ')}`)).status).toBe(200);
    expect((await ben.get(`/api/search?q=${encodeURIComponent('😀'.repeat(200))}`)).status).toBe(200);
    expect((await ben.get(`/api/search?q=${encodeURIComponent('😀'.repeat(201))}`)).status).toBe(422);
  });
  it('disagrees is capped at 5 per hit', async () => {
    await addPage(db, { place: 'company', owner: w.ana, title: 'Capnotes', body: 'capnotes', source: 'h', source_date: PAST });
    for (let i = 0; i < 8; i++) await addPage(db, { place: 'mine', owner: w.ben, title: 'Capnotes', body: `capnotes ${i}` });
    const r = await ben.get('/api/search?q=capnotes');
    expect(r.json.items.length).toBe(9);
    for (const it of r.json.items) expect(it.disagrees.length).toBeLessThanOrEqual(5);
    expect(r.json.items.find((x: any) => x.place.kind === 'company').disagrees).toHaveLength(5);
  });
});
