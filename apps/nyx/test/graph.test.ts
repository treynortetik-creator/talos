import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, PAST, FUTURE, COMPANY_TEAM, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';

let db: TestDb; let w: World; let api: Api; let ana: Client; let ben: Client; let cleo: Client; let anon: Client;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben'); cleo = await new Client(api).signIn('cleo'); anon = new Client(api);
});
afterAll(async () => { await api.close(); await db.drop(); });
const team = (title: string, body: string, o: object = {}) => addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title, body, ...o });
const company = (title: string, body: string, o: object = {}) => addPage(db, { place: 'company', owner: w.ana, title, body, ...o });
const mine = (owner: string, title: string, body: string, o: object = {}) => addPage(db, { place: 'mine', owner, title, body, ...o });
const graph = async (c: Client, qs = '') => (await c.get(`/api/graph${qs}`));

describe('the shape', () => {
  it('nodes carry id, title, place, section, review (and nothing else); edges are { from, to }; no page text anywhere', async () => {
    const b = await company('Shape target', 'SECRET-BODY-TEXT-123 [[Shape source]]', { review_by: PAST });
    const a = await team('Shape source', 'UNIQUE-WORDS-456 [[Shape target]]', { review_by: FUTURE });
    await db.admin.query("update nyx.pages set section = 'Rules', one_line = 'ONE-LINE-789' where id = $1", [a]);
    const r = await graph(ben);
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(['edges', 'edges_truncated', 'nodes', 'total', 'truncated']);
    const src = r.json.nodes.find((n: any) => n.id === a); const tgt = r.json.nodes.find((n: any) => n.id === b);
    expect(src).toEqual({ id: a, title: 'Shape source', place: { kind: 'team', id: w.atlas, name: 'Atlas' }, section: 'Rules', review: { status: 'ok' } });
    expect(tgt).toEqual({ id: b, title: 'Shape target', place: { kind: 'company', id: COMPANY_TEAM, name: 'Company' }, section: null, review: { status: 'late' } });
    expect(r.json.edges).toContainEqual({ from: a, to: b });
    expect(r.json.edges).not.toContainEqual({ from: b, to: a }); // a Company page links to Company pages only
    expect(r.json.total).toBe(r.json.nodes.length); expect(r.json.truncated).toBe(false); expect(r.json.edges_truncated).toBe(false);
    for (const n of r.json.nodes) expect(Object.keys(n).sort()).toEqual(['id', 'place', 'review', 'section', 'title']);
    expect(r.text).not.toMatch(/SECRET-BODY|UNIQUE-WORDS|ONE-LINE/);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('errors', () => {
  it('404 for a foreign team is the same as for a team that does not exist', async () => {
    const a = await graph(cleo, `?place=team:${w.atlas}`); const b = await graph(cleo, '?place=team:11111111-1111-4111-8111-111111111111');
    expect(a.text).toBe(b.text);
  });
});

describe('who sees what', () => {
  it("other people's Mine pages and teams the caller is not in are never present, as nodes or as edges", async () => {
    const bor = (await db.admin.query("insert into nyx.teams (name) values ('Borealis') returning id")).rows[0].id as string;
    await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,true)', [bor, w.ana]);
    const hidden = await addPage(db, { place: 'team', owner: w.ana, team: bor, title: 'Borealis hidden', body: '[[Visible hub]]' });
    const secret = await mine(w.ana, 'Ana private', '[[Visible hub]]');
    const hub = await company('Visible hub', '[[Borealis hidden]] [[Ana private]]');
    const bensMine = await mine(w.ben, 'Ben private', '[[Visible hub]]');
    for (const [who, c] of [['ben', ben], ['cleo', cleo]] as const) {
      const r = (await graph(c)).json; const ids = new Set(r.nodes.map((n: any) => n.id));
      expect(ids.has(hidden), who).toBe(false); expect(ids.has(secret), who).toBe(false); expect(ids.has(hub), who).toBe(true);
      for (const e of r.edges) { expect(ids.has(e.from)).toBe(true); expect(ids.has(e.to)).toBe(true); }
      expect(JSON.stringify(r)).not.toMatch(/Borealis|Ana private/);
      expect(ids.has(bensMine), who).toBe(who === 'ben');
    }
    const a = (await graph(ana)).json;
    expect(a.nodes.some((n: any) => n.id === hidden)).toBe(true);
    expect(a.nodes.some((n: any) => n.id === bensMine)).toBe(false);
    expect(a.edges).toContainEqual({ from: hidden, to: hub });
  });
  it('a member who leaves a team stops seeing its pages in the graph', async () => {
    const id = await team('Atlas leaver page', 'x');
    expect((await graph(ben)).json.nodes.some((n: any) => n.id === id)).toBe(true);
    await db.admin.query('delete from nyx.team_members where team_id = $1 and user_id = $2', [w.atlas, w.ben]);
    try { expect((await graph(ben)).json.nodes.some((n: any) => n.id === id)).toBe(false); }
    finally { await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,false)', [w.atlas, w.ben]); }
  });
});

describe('pages that are never present', () => {
  it('deleted (archived) pages and briefs are not nodes and not edge ends', async () => {
    const gone = await mine(w.ben, 'Gone soon', '[[Live partner]]'); const live = await mine(w.ben, 'Live partner', '[[Gone soon]]');
    expect((await graph(ben)).json.edges).toEqual(expect.arrayContaining([{ from: gone, to: live }, { from: live, to: gone }]));
    expect((await ben.del(`/api/pages/${gone}?base_version=1`)).status).toBe(200);
    const brief = (await db.admin.query(
      "insert into nyx.pages (place, owner_user, title, body, page_type, brief_state, brief_missing) values ('mine',$1,'Brief page','[[Live partner]] [[Gone soon]]','brief','arrived','{}') returning id", [w.ben])).rows[0].id as string;
    await db.admin.query("update nyx.pages set body = body || ' [[Brief page]]' where id = $1", [live]);
    const archived = await team('Archived page', '[[Live partner]]'); await db.admin.query("update nyx.pages set status = 'archived' where id = $1", [archived]);
    const r = (await graph(ben)).json; const ids = new Set(r.nodes.map((n: any) => n.id));
    for (const x of [gone, brief, archived]) expect(ids.has(x)).toBe(false);
    expect(ids.has(live)).toBe(true);
    for (const e of r.edges) for (const x of [gone, brief, archived]) { expect(e.from).not.toBe(x); expect(e.to).not.toBe(x); }
    expect(r.total).toBe(r.nodes.length);
  });
});

describe('the place filter', () => {
  it('mine, company and team:<id> each give only that place, and edges only between those pages', async () => {
    const m = await mine(w.ben, 'Filter mine', '[[Filter team]] [[Filter company]]');
    const t = await team('Filter team', '[[Filter company]] [[Filter mine]]');
    const co = await company('Filter company', '[[Filter team]]');
    const all = (await graph(ben)).json;
    expect(all.edges).toEqual(expect.arrayContaining([{ from: m, to: t }, { from: m, to: co }, { from: t, to: co }]));
    expect(all.edges).not.toContainEqual({ from: co, to: t }); expect(all.edges).not.toContainEqual({ from: t, to: m });
    const onlyMine = (await graph(ben, '?place=mine')).json;
    expect(onlyMine.nodes.every((n: any) => n.place.kind === 'mine')).toBe(true);
    expect(onlyMine.nodes.some((n: any) => n.id === m)).toBe(true);
    const onlyCo = (await graph(ben, '?place=company')).json;
    expect(onlyCo.nodes.every((n: any) => n.place.kind === 'company')).toBe(true);
    expect(onlyCo.edges.some((e: any) => e.from === t || e.to === t || e.from === m)).toBe(false);
    const onlyTeam = (await graph(ben, `?place=team:${w.atlas}`)).json;
    expect(onlyTeam.nodes.every((n: any) => n.place.kind === 'team' && n.place.id === w.atlas)).toBe(true);
    const ids = new Set(onlyTeam.nodes.map((n: any) => n.id));
    expect(ids.has(t)).toBe(true);
    for (const e of onlyTeam.edges) { expect(ids.has(e.from)).toBe(true); expect(ids.has(e.to)).toBe(true); }
    // totals follow the filter
    expect(onlyTeam.total).toBe(onlyTeam.nodes.length);
    expect(all.total).toBeGreaterThan(onlyTeam.total);
  });
  it('mine never shows another person\'s pages even by asking for it', async () => {
    const r = (await graph(cleo, '?place=mine')).json;
    expect(r.nodes.every((n: any) => n.place.kind === 'mine')).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/Ben private|Ana private/);
  });
});

