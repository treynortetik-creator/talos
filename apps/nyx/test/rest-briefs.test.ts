import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';

let db: TestDb; let w: World; let api: Api;
let ana: Client; let ben: Client; let out: Client;
let b1: string; let b2: string; let b3: string; let anaBrief: string;
const openedAt = async (id: string) => (await db.admin.query('select opened_at from nyx.pages where id = $1', [id])).rows[0].opened_at as Date | null;
const brief = async (owner: string, title: string, at: string, state = 'arrived', missing: string[] = []) =>
  (await db.admin.query(
    "insert into nyx.pages (place, owner_user, title, body, page_type, brief_state, brief_missing, created_at) values ('mine',$1,$2,'Markdown body','brief',$3,$4,$5) returning id",
    [owner, title, state, missing, at])).rows[0].id as string;

beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben'); out = new Client(api);
  b1 = await brief(w.ben, 'Monday', '2001-01-01T13:30:00Z');
  b2 = await brief(w.ben, 'Tuesday', '2001-01-02T13:41:00Z', 'partial', ['meetings']);
  b3 = await brief(w.ben, 'Wednesday', '2001-01-03T13:30:00Z');
  anaBrief = await brief(w.ana, 'Ana morning', '2001-01-02T10:00:00Z');
});
afterAll(async () => { await api.close(); await db.drop(); });

describe('GET /api/briefs', () => {
  it('shape, newest first, only the caller\'s own', async () => {
    const r = await ben.get('/api/briefs');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect(r.json).toEqual({
      items: [
        { id: b3, date: '2001-01-03', state: 'arrived', title: 'Wednesday', arrived_at: '2001-01-03T13:30:00Z', opened_at: null },
        { id: b2, date: '2001-01-02', state: 'partial', title: 'Tuesday', arrived_at: '2001-01-02T13:41:00Z', opened_at: null },
        { id: b1, date: '2001-01-01', state: 'arrived', title: 'Monday', arrived_at: '2001-01-01T13:30:00Z', opened_at: null },
      ],
      next_cursor: null,
    });
    expect((await ana.get('/api/briefs')).json.items.map((x: any) => x.id)).toEqual([anaBrief]);
  });
  it('date= returns at most that day; the day is in the person\'s zone', async () => {
    expect((await ben.get('/api/briefs?date=2001-01-02')).json.items.map((x: any) => x.id)).toEqual([b2]);
    expect((await ben.get('/api/briefs?date=2001-01-09')).json.items).toEqual([]);
    expect((await ben.put('/api/settings', { time_zone: 'Pacific/Auckland' })).status).toBe(200); // UTC+13 in January: 13:30Z is the next day
    expect((await ben.get('/api/briefs?date=2001-01-02')).json.items.map((x: any) => x.id)).toEqual([b1]);
    await ben.put('/api/settings', { time_zone: 'UTC' });
  });
  it('limit and cursor; bad date, limit, cursor are 400', async () => {
    const a = await ben.get('/api/briefs?limit=2');
    expect(a.json.items.map((x: any) => x.id)).toEqual([b3, b2]); expect(a.json.next_cursor).toBeTruthy();
    const b = await ben.get(`/api/briefs?limit=2&cursor=${a.json.next_cursor}`);
    expect(b.json.items.map((x: any) => x.id)).toEqual([b1]); expect(b.json.next_cursor).toBeNull();
    for (const p of ['date=yesterday', 'date=2001-13-45', 'limit=0', 'limit=101', 'cursor=nope', `limit=3&cursor=${a.json.next_cursor}`, 'x=1']) {
      expect((await ben.get(`/api/briefs?${p}`)).status, p).toBe(400);
    }
  });
  it('401 signed out', async () => {
    const r = await out.get('/api/briefs');
    expect(r.status).toBe(401); expect(r.json.error.code).toBe('unauthenticated');
  });
  it('writes are 405: there is no create, change or delete here', async () => {
    expect((await ben.post('/api/briefs', {})).status).toBe(405);
    expect((await ben.put(`/api/briefs/${b1}`, {})).status).toBe(405);
  });
});

describe('an archived brief is out of every list and read', () => {
  it('not listed, 404 on read, and reading it stamps nothing', async () => {
    const id = await brief(w.ben, 'Old archived', '2001-01-10T13:30:00Z');
    await db.admin.query("update nyx.pages set status = 'archived' where id = $1", [id]);
    expect((await ben.get('/api/briefs')).json.items.map((x: any) => x.id)).not.toContain(id);
    expect((await ben.get('/api/briefs?date=2001-01-10')).json.items).toEqual([]);
    expect((await ben.get(`/api/briefs/${id}`)).status).toBe(404);
    expect(await openedAt(id)).toBeNull();
  });
});

describe('GET /api/briefs/:id', () => {
  it('only this read stamps opened_at: list, start, me, settings, search, pages/:id and others\' reads do not', async () => {
    await ben.get('/api/briefs'); await ben.get('/api/start'); await ben.get('/api/me'); await ben.get('/api/settings');
    await ben.get('/api/search?q=Monday'); await ben.get(`/api/pages/${b1}`); await ben.get(`/api/briefs?date=2001-01-01`);
    await ana.get(`/api/briefs/${b1}`); // not hers: 404, and no stamp
    await out.get(`/api/briefs/${b1}`);
    expect(await openedAt(b1)).toBeNull();
    expect((await ben.get('/api/start')).json.latest_brief.opened_at).toBeNull();
    const r = await ben.get(`/api/briefs/${b1}`);
    expect(r.status).toBe(200);
    expect(await openedAt(b1)).not.toBeNull();
  });
  it('shape is a Brief (6.7); the first read returns opened_at, later reads the same time', async () => {
    const first = await ben.get(`/api/briefs/${b2}`);
    expect(first.json).toEqual({
      id: b2, date: '2001-01-02', is_today: false, state: 'partial', title: 'Tuesday', due_at: '2001-01-02T07:30:00Z',
      arrived_at: '2001-01-02T13:41:00Z', opened_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/), run: null,
      sources: [{ kind: 'meetings', name: 'Meetings', state: 'missing', read_up_to: null, note: null }],
      parts: { needs_you: [], today: [], changed: [], due_48h: [] }, body: 'Markdown body',
    });
    await new Promise((r) => setTimeout(r, 1100));
    const second = await ben.get(`/api/briefs/${b2}`);
    expect(second.json.opened_at).toBe(first.json.opened_at);
    expect((await ben.get('/api/briefs')).json.items.find((x: any) => x.id === b2).opened_at).toBe(first.json.opened_at);
    expect((await ben.get('/api/start')).json.latest_brief.opened_at).toBeNull(); // b3 is the latest and unread
  });
  it('404 for another person\'s brief, a page that is not a brief, a malformed or unknown id; the same answer for each', async () => {
    const page = (await db.admin.query("insert into nyx.pages (place, owner_user, title) values ('mine',$1,'Not a brief') returning id", [w.ben])).rows[0].id;
    const answers = [];
    for (const id of [anaBrief, page, 'not-a-uuid', '00000000-0000-4000-8000-000000000000']) {
      const r = await ben.get(`/api/briefs/${id}`);
      expect(r.status, id).toBe(404);
      answers.push(JSON.stringify(r.json));
    }
    expect(new Set(answers).size).toBe(1);
    expect(await openedAt(anaBrief)).toBeNull();
  });
  it('401 signed out, nothing stamped', async () => {
    const r = await out.get(`/api/briefs/${b3}`);
    expect(r.status).toBe(401);
    expect(await openedAt(b3)).toBeNull();
  });
});
