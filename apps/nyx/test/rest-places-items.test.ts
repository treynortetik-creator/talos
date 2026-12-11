import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, COMPANY_TEAM, PAST, FUTURE, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';

let db: TestDb; let w: World; let api: Api;
let ana: Client; let ben: Client; let cleo: Client; let out: Client;
let benItem: string; let benDone: string; let anaItem: string;
const item = async (owner: string, text: string, o: { due?: string | null; kind?: string | null; link?: string | null; done?: boolean } = {}) =>
  (await db.admin.query(
    'insert into nyx.open_items (owner_user, text, due_date, source_kind, link, done_at) values ($1,$2,$3,$4,$5,$6) returning id',
    [owner, text, o.due ?? null, o.kind ?? null, o.link ?? null, o.done ? '2001-01-05T10:00:00Z' : null])).rows[0].id as string;
const doneAt = async (id: string) => (await db.admin.query('select done_at from nyx.open_items where id = $1', [id])).rows[0].done_at as Date | null;
const patch = (c: Client, id: string, body: unknown, o = {}) => c.req('PATCH', `/api/items/${id}`, body, o);

beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben'); cleo = await new Client(api).signIn('cleo'); out = new Client(api);
  benItem = await item(w.ben, 'Send the notes', { due: '2001-02-03', kind: 'mail', link: 'https://example.com/m/1' });
  benDone = await item(w.ben, 'Old thing', { done: true });
  anaItem = await item(w.ana, 'Ana task');
  // Atlas: three pages, one with a section, one due soon, one owned by ben; company: one page; mine (ben): one page
  await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'A1', review_by: PAST });
  const a2 = await addPage(db, { place: 'team', owner: w.ben, team: w.atlas, title: 'A2', review_by: FUTURE });
  await db.admin.query("update nyx.pages set section = 'Phones' where id = $1", [a2]);
  const a3 = await addPage(db, { place: 'team', owner: w.ben, team: w.atlas, title: 'A3', review_by: FUTURE });
  await db.admin.query("update nyx.pages set section = 'Returns' where id = $1", [a3]);
  await addPage(db, { place: 'company', owner: w.ana, title: 'C1' });
  await addPage(db, { place: 'mine', owner: w.ben, title: 'M1', review_by: PAST });
  await addPage(db, { place: 'mine', owner: w.cleo, title: 'Cleo M' });
});
afterAll(async () => { await api.close(); await db.drop(); });

describe('PATCH /api/items/:id', () => {
  it('ticks and unticks; the answer is the OpenItem', async () => {
    const r = await patch(ben, benItem, { done: true });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect(r.json).toEqual({ id: benItem, text: 'Send the notes', due: '2001-02-03', source: { kind: 'mail', link: 'https://example.com/m/1' }, done: true, done_at: expect.stringMatching(/Z$/) });
    const first = r.json.done_at;
    expect(await doneAt(benItem)).not.toBeNull();
    await new Promise((x) => setTimeout(x, 1100));
    expect((await patch(ben, benItem, { done: true })).json.done_at).toBe(first); // ticking again keeps the time
    const u = await patch(ben, benItem, { done: false });
    expect(u.json).toMatchObject({ done: false, done_at: null });
    expect(await doneAt(benItem)).toBeNull();
    expect((await ben.get('/api/start')).json.open_items.items.find((i: any) => i.id === benDone)).toMatchObject({ done: true });
  });
  it('404 for another person\'s item, an unknown id and a malformed id, all the same; nothing changes', async () => {
    const answers = [];
    for (const id of [anaItem, '00000000-0000-4000-8000-000000000000', 'nope']) {
      const r = await patch(ben, id, { done: true });
      expect(r.status, id).toBe(404);
      answers.push(JSON.stringify(r.json));
    }
    expect(new Set(answers).size).toBe(1);
    expect(await doneAt(anaItem)).toBeNull();
    expect((await patch(cleo, anaItem, { done: true })).status).toBe(404);
  });
  it('a malformed id is 404 even with a bad body', async () => {
    expect((await patch(ben, 'nope', { done: 'x' })).status).toBe(404);
  });
  it('422 fields: done missing, not a boolean, unknown field', async () => {
    for (const [body, field, code] of [[{}, 'done', 'required'], [{ done: 'yes' }, 'done', 'bad_format'], [{ done: 1 }, 'done', 'bad_format'], [{ done: true, text: 'x' }, 'text', 'unknown_field']] as const) {
      const r = await patch(ben, benItem, body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      expect(r.json.error.code).toBe('validation_failed');
      expect(r.json.error.fields).toContainEqual({ field, code, message: expect.any(String) });
    }
  });
  it('403 bad_origin: missing, null and wrong Origin; nothing changes', async () => {
    for (const origin of [null, 'null', 'https://evil.example.com']) {
      const r = await patch(ben, benItem, { done: true }, { origin });
      expect(r.status, String(origin)).toBe(403); expect(r.json.error.code).toBe('bad_origin');
    }
    expect(await doneAt(benItem)).toBeNull();
  });
  it('401 signed out, and with a bearer', async () => {
    const r = await patch(out, benItem, { done: true });
    expect(r.status).toBe(401); expect(r.json.error.code).toBe('unauthenticated');
    const tok = (await (await fetch(`${api.base}/dev/token?user=ben&scope=nyx`)).json()).token;
    expect((await patch(out, benItem, { done: true }, { headers: { authorization: `Bearer ${tok}` } })).status).toBe(401);
    expect(await doneAt(benItem)).toBeNull();
  });
  it('415 for a body that is not JSON; 405 for DELETE and GET', async () => {
    expect((await patch(ben, benItem, undefined, { raw: 'done=true', headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await ben.req('DELETE', `/api/items/${benItem}`)).status).toBe(405);
    expect((await ben.get(`/api/items/${benItem}`)).status).toBe(405);
  });
});

describe('GET /api/places/:id', () => {
  it('a team the caller curates: full shape', async () => {
    const r = await ana.get(`/api/places/${w.atlas}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect(r.json).toEqual({
      place: { kind: 'team', id: w.atlas, name: 'Atlas' }, my_role: 'curator', page_total: 3,
      counts: { all: 3, review_due: 1, yours: 1 }, sections: ['Phones', 'Returns'],
      curators: [{ id: w.ana, display_name: 'Ana', is_me: true }],
      members: [{ person: { id: w.ana, display_name: 'Ana', is_me: true }, role: 'curator' }, { person: { id: w.ben, display_name: 'Ben', is_me: false }, role: 'member' }],
      can: { add_page: true, suggest_page: true },
    });
  });
  it('a member sees the same roster, can suggest but not add; disabled people are not listed', async () => {
    const r = await ben.get(`/api/places/${w.atlas}`);
    expect(r.json).toMatchObject({ my_role: 'member', counts: { all: 3, review_due: 1, yours: 2 }, can: { add_page: false, suggest_page: true } });
    expect(JSON.stringify(r.json)).not.toContain('Dev');
  });
  it('Company: any signed-in person; no member list; curators named', async () => {
    const r = await cleo.get(`/api/places/${COMPANY_TEAM}`);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      place: { kind: 'company', id: COMPANY_TEAM, name: 'Company' }, my_role: 'member', page_total: 1,
      counts: { all: 1, review_due: 0, yours: 0 }, sections: [], curators: [{ id: w.ana, display_name: 'Ana', is_me: false }], members: [],
      can: { add_page: false, suggest_page: true },
    });
    expect((await ana.get(`/api/places/${COMPANY_TEAM}`)).json).toMatchObject({ my_role: 'curator', can: { add_page: true, suggest_page: true } });
  });
  it('Mine: the caller\'s own pages only; role owner; add yes, suggest no', async () => {
    const r = await ben.get('/api/places/mine');
    expect(r.json).toEqual({
      place: { kind: 'mine', id: 'mine', name: 'Mine' }, my_role: 'owner', page_total: 1, counts: { all: 1, review_due: 1, yours: 1 },
      sections: [], curators: [], members: [], can: { add_page: true, suggest_page: false },
    });
    expect((await cleo.get('/api/places/mine')).json.page_total).toBe(1);
  });
  it('404 for a team the caller is not in, an unknown team and a malformed id, all the same', async () => {
    const answers = [];
    for (const id of [w.atlas, '00000000-0000-4000-8000-000000000000', 'nope']) {
      const r = await cleo.get(`/api/places/${id}`);
      expect(r.status, id).toBe(404);
      answers.push(JSON.stringify(r.json));
    }
    expect(new Set(answers).size).toBe(1);
  });
  it('401 signed out', async () => {
    const r = await out.get(`/api/places/${w.atlas}`);
    expect(r.status).toBe(401); expect(r.json.error.code).toBe('unauthenticated');
  });
  it('writes are 405', async () => {
    expect((await ana.post(`/api/places/${w.atlas}`, {})).status).toBe(405);
  });
  it('a person removed from the team gets 404 at once', async () => {
    await db.admin.query('delete from nyx.team_members where team_id = $1 and user_id = $2', [w.atlas, w.ben]);
    expect((await ben.get(`/api/places/${w.atlas}`)).status).toBe(404);
    await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,false)', [w.atlas, w.ben]);
  });
});
