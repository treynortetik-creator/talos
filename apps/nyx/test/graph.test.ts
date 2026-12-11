import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, PAST, FUTURE, COMPANY_TEAM, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';
import { withUser } from '../src/db.ts';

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
const key = (e: { from: string; to: string }) => `${e.from}>${e.to}`;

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
  it('a page with no review date has review null', async () => {
    const id = await mine(w.ben, 'No review date', 'x'); await db.admin.query('update nyx.pages set review_by = null where id = $1', [id]);
    expect((await graph(ben)).json.nodes.find((n: any) => n.id === id).review).toBeNull();
  });
});

describe('errors', () => {
  it('401 signed out; 422 for a bad place or limit; 404 for a team the caller is not in', async () => {
    expect((await graph(anon)).status).toBe(401);
    for (const qs of ['?place=', '?place=everything', '?place=team', '?place=team:nope', '?place=Mine', '?limit=0', '?limit=-1', '?limit=2001', '?limit=abc', '?limit=', '?limit=1.5', '?limit=1e3', '?limit=%202', '?limit=99999999999']) {
      const r = await graph(ben, qs);
      expect(r.status, qs).toBe(422); expect(r.json.error?.code ?? r.json.code, qs).toBe('validation_failed');
    }
    expect((await graph(ben, '?limit=2000')).status).toBe(200);
    expect((await graph(ben, '?limit=1')).status).toBe(200);
    expect((await graph(cleo, `?place=team:${w.atlas}`)).status).toBe(404);
    expect((await graph(cleo, '?place=team:11111111-1111-4111-8111-111111111111')).status).toBe(404);
    expect((await graph(ben, `?place=team:${w.atlas}`)).status).toBe(200);
  });
  it('place=team:<the Company id> is the Company, as places/:id says', async () => {
    const a = (await graph(ben, `?place=team:${COMPANY_TEAM}`)).json; const b = (await graph(ben, '?place=company')).json;
    expect(a.nodes.length).toBeGreaterThan(0); expect(a).toEqual(b);
  });
  it('404 for a foreign team is the same as for a team that does not exist', async () => {
    const a = await graph(cleo, `?place=team:${w.atlas}`); const b = await graph(cleo, '?place=team:11111111-1111-4111-8111-111111111111');
    expect(a.text).toBe(b.text);
  });
  it('only GET exists', async () => {
    expect((await ben.post('/api/graph', {})).status).toBe(405);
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

describe('edges are the per-page resolved links', () => {
  it('for every page and every person in the seed, graph edges equal resolve_links page by page (self links included)', { timeout: 90_000 }, async () => {
    const t = (place: 'mine' | 'team' | 'company', owner: string, title: string, body: string, aliases: string[] = []) =>
      addPage(db, { place, owner, team: place === 'team' ? w.atlas : null, title, body, aliases });
    await t('company', w.ana, 'Eq policy', 'Company rule. See [[eq rules]] and [[Eq house]].', ['eq rules']);
    await t('team', w.ana, 'Eq policy', 'Atlas rule. See [[eq policy]] [[eq rules]] [[eq house]] [[eq mine]].', ['eq house']);
    await t('team', w.ben, 'Eq house', 'Atlas house. [[Eq policy]]');
    await t('mine', w.ana, 'Eq policy', 'Ana private. [[eq policy]] [[eq house]] [[eq mine]]');
    await t('mine', w.ben, 'eq MINE', 'Ben private. [[eq policy]] [[eq house]]', ['eq rules']);
    await t('company', w.ana, 'Eq tie', 'Older page with the title.');
    await t('company', w.ana, 'Eq tie later', 'Newer page, same word as an alias.', ['eq tie']);
    await t('company', w.ana, 'Eq dup', 'Older duplicate title.');
    await t('company', w.ben, 'Eq dup', 'Newer duplicate title.');
    await t('company', w.ana, 'Eq far', 'Company title, older.');
    await t('team', w.ana, 'Eq near', 'Atlas alias, newer, nearer.', ['eq far']);
    await t('mine', w.ana, 'Eq linker mine', 'See [[eq tie]] [[eq dup]] [[eq far]] [[eq tie later]] [[Eq linker mine]].');
    await t('team', w.ben, 'Eq linker team', 'See [[eq tie]] [[eq dup]] [[eq far]].');
    await t('company', w.ana, 'Eq linker company', 'See [[eq tie]] [[eq dup]] [[eq far]] [[Eq policy|words]].');
    await t('mine', w.cleo, 'Eq rules', 'Cleo private. [[eq policy]] [[eq mine]] [[Eq rules|words]]');
    // a long page: only the first 1,000 distinct link texts count, as in resolve_links (targets 990 to 1010 exist; 1000 and up are past the cap)
    for (let i = 990; i <= 1010; i++) await t('company', w.ana, `Cap ${String(i).padStart(4, '0')}`, 'x');
    await t('company', w.ana, 'Cap linker', Array.from({ length: 1100 }, (_, i) => `[[Cap ${String(i).padStart(4, '0')}]]`).join(' '));
    let checked = 0;
    for (const [user, c] of [[w.ana, ana], [w.ben, ben], [w.cleo, cleo]] as const) {
      const g = (await graph(c)).json;
      expect(g.truncated).toBe(false); expect(g.edges_truncated).toBe(false);
      const ids = new Set(g.nodes.map((n: any) => n.id));
      const want = new Set<string>();
      const pages = (await withUser(db.app, user, (cx) => cx.query("select id, body, place, team_id from nyx.pages where status = 'current' and page_type = 'page'"))).rows;
      expect(pages.length).toBe(g.nodes.length);
      for (const p of pages) {
        const lr = (await withUser(db.app, user, (cx) => cx.query('select links from nyx.resolve_links($1, $2, $3)', [p.body, p.place, p.team_id]))).rows[0].links as { id: string }[];
        for (const l of lr) if (ids.has(l.id)) want.add(`${p.id}>${l.id}`);
        checked++;
      }
      expect(g.edges.map(key).sort()).toEqual([...want].sort());
      expect(want.size).toBeGreaterThan(5);
      expect([...want].filter((x) => x.startsWith((pages.find((p) => p.body.startsWith('[[Cap 0000]]')) ?? { id: '-' }).id)).length).toBe(10);
    }
    expect(checked).toBeGreaterThan(30);
  });
  it('edges are not repeated, and a page linked twice (title and alias words) is one edge', async () => {
    const tgt = await company('Twice target', 'x', { aliases: ['Twice alias'] });
    const src = await team('Twice source', '[[Twice target]] [[twice alias]] [[Twice target|again]]');
    const e = (await graph(ben)).json.edges.filter((x: any) => x.from === src);
    expect(e).toEqual([{ from: src, to: tgt }]);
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
  it('a person in two teams gets only the one asked for', async () => {
    const bor = (await db.admin.query("select id from nyx.teams where name = 'Borealis'")).rows[0].id as string;
    const b = (await graph(ana, `?place=team:${bor}`)).json; const a = (await graph(ana, `?place=team:${w.atlas}`)).json;
    expect(b.nodes.length).toBeGreaterThan(0); expect(a.nodes.length).toBeGreaterThan(0);
    expect(b.nodes.every((n: any) => n.place.id === bor)).toBe(true); expect(a.nodes.every((n: any) => n.place.id === w.atlas)).toBe(true);
    expect(a.total).toBe(a.nodes.length); expect(b.total).toBe(b.nodes.length);
  });
  it('mine never shows another person\'s pages even by asking for it', async () => {
    const r = (await graph(cleo, '?place=mine')).json;
    expect(r.nodes.every((n: any) => n.place.kind === 'mine')).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/Ben private|Ana private/);
  });
});

describe('ordering and truncation of nodes', () => {
  it('most links first, then title; limit keeps the top ones and truncated says so; edges only join kept nodes', async () => {
    const hubA = await company('Trunc hub A', 'x'); const hubB = await company('Trunc hub B', 'x');
    const leaves: string[] = [];
    for (let i = 0; i < 12; i++) leaves.push(await company(`Trunc leaf ${i}`, '[[Trunc hub A]] [[Trunc hub B]]'));
    const lone = await company('Trunc lone', '[[Trunc hub A]]');
    const full = (await graph(ben, '?place=company')).json;
    const rank = full.nodes.map((n: any) => n.id);
    expect(rank.slice(0, 2)).toEqual([hubA, hubB]);   // A: 13 links in, B: 12 in; leaves have 2
    const ti = (id: string) => full.nodes.find((n: any) => n.id === id).title as string;
    const deg = (id: string) => full.edges.filter((e: any) => e.from !== e.to && (e.from === id || e.to === id)).length;
    for (let i = 1; i < full.nodes.length; i++) {
      const a = full.nodes[i - 1]; const b = full.nodes[i];
      expect(deg(a.id) > deg(b.id) || (deg(a.id) === deg(b.id) && a.title.toLowerCase() <= b.title.toLowerCase()), `${a.title} before ${b.title}`).toBe(true);
    }
    void ti; void lone;
    const k = rank.indexOf(leaves[0]) + 1; expect(k).toBeGreaterThan(2); expect(k).toBeLessThan(full.total);
    const cut = (await graph(ben, `?place=company&limit=${k}`)).json;
    expect(cut.nodes.map((n: any) => n.id)).toEqual(rank.slice(0, k));
    expect(cut.truncated).toBe(true); expect(cut.total).toBe(full.total);
    const kept = new Set(cut.nodes.map((n: any) => n.id));
    expect(cut.edges.length).toBeGreaterThan(0);
    for (const e of cut.edges) { expect(kept.has(e.from)).toBe(true); expect(kept.has(e.to)).toBe(true); }
    expect(cut.edges.map(key).sort()).toEqual(full.edges.filter((e: any) => kept.has(e.from) && kept.has(e.to)).map(key).sort());
    expect((await graph(ben, `?place=company&limit=${full.total}`)).json.truncated).toBe(false);
    expect((await graph(ben, `?place=company&limit=${full.total - 1}`)).json.truncated).toBe(true);
    void leaves;
  });
});

describe('the audit', () => {
  it('one graph row per call: counts only, no page id, no titles, no words', async () => {
    await team('Audit title ZEBRA', '[[Audit other QUOKKA]]'); await team('Audit other QUOKKA', 'x');
    await db.admin.query("delete from nyx.audit_log where action = 'graph'");
    expect((await graph(ben)).status).toBe(200);
    const rows = (await db.admin.query("select * from nyx.audit_log where action = 'graph'")).rows;
    expect(rows).toHaveLength(1);
    const r = (await graph(ben)).json; // a second call is a second row
    const rows2 = (await db.admin.query("select * from nyx.audit_log where action = 'graph' order by id")).rows;
    expect(rows2).toHaveLength(2);
    expect(rows[0].user_id).toBe(w.ben); expect(rows[0].page_id).toBeNull(); expect(rows[0].proposal_id).toBeNull(); expect(rows[0].place).toBeNull();
    expect(Object.keys(rows[0].detail).sort()).toEqual(['edges', 'edges_truncated', 'nodes', 'total', 'truncated']);
    expect(rows[0].detail).toEqual({ nodes: r.nodes.length, edges: r.edges.length, total: r.total, truncated: false, edges_truncated: false });
    expect(JSON.stringify(rows2)).not.toMatch(/ZEBRA|QUOKKA/);
    await graph(ben, '?place=company');
    const last = (await db.admin.query("select place from nyx.audit_log where action = 'graph' order by id desc limit 1")).rows[0];
    expect(last.place).toBe('company');
    // a refused call writes nothing
    await db.admin.query("delete from nyx.audit_log where action = 'graph'");
    await graph(ben, '?limit=0'); await graph(cleo, `?place=team:${w.atlas}`); await graph(anon);
    expect((await db.admin.query("select 1 from nyx.audit_log where action = 'graph'")).rowCount).toBe(0);
  });
  it('the policy lets the app write graph rows only as itself, and still refuses unknown actions', async () => {
    const ins = (user: string, action: string) => withUser(db.app, user, (c) => c.query("insert into nyx.audit_log (user_id, action, place, detail) values ($1, $2, null, '{}')", [user, action]));
    await ins(w.ben, 'graph');
    await expect(ins(w.cleo, 'graph').then(() => ins(w.ben, 'graphs'))).rejects.toThrow(/row-level security/);
    await expect(withUser(db.app, w.ben, (c) => c.query("insert into nyx.audit_log (user_id, action, detail) values ($1, 'graph', '{}')", [w.ana]))).rejects.toThrow(/row-level security/);
  });
});

describe('size: 2,000 pages and 10,000 links', () => {
  let big: TestDb; let bapi: Api; let bc: Client;
  beforeAll(async () => {
    big = await createTestDb(); const bw = await seedWorld(big); bapi = await startApi(big);
    bc = await new Client(bapi).signIn('ben');
    // 2,000 team pages "Node 0000".. ; page i links to 5 others (a ring with strides), so 10,000 distinct links. A 'to' label can be a title or an alias.
    await big.admin.query(
      `insert into nyx.pages (place, owner_user, team_id, title, one_line, aliases, body, source, source_date, checked_date, review_by)
       select 'team', $1, $2, 'Node ' || lpad(i::text, 4, '0'), '', case when i % 10 = 0 then array['Alias ' || lpad(i::text, 4, '0')] else '{}' end,
              'Some words about node ' || i || '. ' || (select string_agg('[[Node ' || lpad((((i + s) % 2000))::text, 4, '0') || ']]', ' ') from unnest(array[1, 7, 31, 127, 501]) s),
              'handbook', $3, $3, $4
         from generate_series(0, 1999) i`, [bw.ana, bw.atlas, PAST, FUTURE]);
    await big.admin.query('vacuum analyze nyx.pages'); // what autovacuum does on a real database: it empties the GIN pending lists a bulk load leaves
  }, 180_000);
  afterAll(async () => { await bapi.close(); await big.drop(); });
  it('answers in under 300 ms (best of five, after one warm-up)', { timeout: 120_000 }, async () => {
    const r0 = await bc.get('/api/graph'); expect(r0.status).toBe(200);
    expect(r0.json.nodes).toHaveLength(2000); expect(r0.json.edges).toHaveLength(10_000);
    expect(r0.json.truncated).toBe(false); expect(r0.json.edges_truncated).toBe(false);
    const times: number[] = [];
    for (let i = 0; i < 5; i++) { const t = performance.now(); const r = await bc.get('/api/graph'); times.push(performance.now() - t); expect(r.status).toBe(200); }
    process.stderr.write(`graph 2000 pages / 10000 links, ms: ${times.map((x) => Math.round(x)).join(' ')}\n`);
    expect(Math.min(...times)).toBeLessThan(300);
  });
  it('more than 10,000 edges: edges_truncated, exactly 10,000 kept, all between returned nodes; fewer nodes: truncated', { timeout: 120_000 }, async () => {
    await big.admin.query(
      `update nyx.pages set body = body || ' [[Node ' || lpad(((substring(title from 6)::int + 3) % 2000)::text, 4, '0') || ']] [[Alias ' || lpad((((substring(title from 6)::int + 2) / 10 * 10) % 2000)::text, 4, '0') || ']]'`);
    const r = (await bc.get('/api/graph')).json;
    expect(r.edges_truncated).toBe(true); expect(r.edges).toHaveLength(10_000); expect(r.truncated).toBe(false);
    const ids = new Set(r.nodes.map((n: any) => n.id));
    for (const e of r.edges) { expect(ids.has(e.from)).toBe(true); expect(ids.has(e.to)).toBe(true); }
    expect(new Set(r.edges.map(key)).size).toBe(10_000);
    const n = (await bc.get('/api/graph?limit=500')).json;
    expect(n.nodes).toHaveLength(500); expect(n.truncated).toBe(true); expect(n.total).toBe(2000);
    const kept = new Set(n.nodes.map((x: any) => x.id));
    for (const e of n.edges) { expect(kept.has(e.from)).toBe(true); expect(kept.has(e.to)).toBe(true); }
    const d = (await big.admin.query("select detail from nyx.audit_log where action = 'graph' order by id desc limit 1")).rows[0].detail;
    expect(d).toMatchObject({ nodes: 500, truncated: true });
  });
});

describe('one reader cannot make the graph costly for everyone', () => {
  let d: TestDb; let dapi: Api; let dw: World; let dben: Client; let dcleo: Client;
  beforeAll(async () => {
    d = await createTestDb(); dw = await seedWorld(d); dapi = await startApi(d);
    dben = await new Client(dapi).signIn('ben'); dcleo = await new Client(dapi).signIn('cleo');
  }, 120_000);
  afterAll(async () => { await dapi.close(); await d.drop(); });
  const clear = async () => { await d.admin.query('delete from nyx.page_versions'); await d.admin.query('delete from nyx.pages'); };
  const timed = async (c: Client, p: string) => { const t = performance.now(); const r = await c.get(p); return { r, ms: performance.now() - t }; };

  it('2,000 Mine pages of 4,900 characters of distinct links (980,000 words): 422 too_large at once, with counts', async () => {
    await clear();
    await d.admin.query(
      `insert into nyx.pages (place, owner_user, title, body) select 'mine', $1, 'Words ' || i,
         (select string_agg('[[w' || i || '_' || j || ']]', '') from generate_series(1, 490) j) from generate_series(1, 2000) i`, [dw.ben]);
    const { r, ms } = await timed(dben, '/api/graph?limit=1');
    expect(r.status).toBe(422); expect(r.json.error.code).toBe('too_large');
    expect(r.json.error.counts.pages).toBe(2000); expect(r.json.error.counts.link_words).toBeGreaterThan(200_000);
    process.stderr.write(`too_large words: ${Math.round(ms)} ms\n`); expect(ms).toBeLessThan(1000); // the cap answers; the 2 s timeout is not what stopped it
  }, 120_000);
  it('300 Mine pages of about 200 KB: 422 too_large at once', async () => {
    await clear();
    await d.admin.query(
      `insert into nyx.pages (place, owner_user, title, body) select 'mine', $1, 'Long ' || i, repeat('word [[long target ' || i || ']] and more text here. ', 4000) from generate_series(1, 300) i`, [dw.ben]);
    const { r, ms } = await timed(dben, '/api/graph?limit=1');
    expect(r.status).toBe(422); expect(r.json.error.code).toBe('too_large'); process.stderr.write(`too_large long: ${Math.round(ms)} ms\n`); expect(ms).toBeLessThan(1000);
  }, 120_000);
  it('2,000 Mine pages all titled "hub", each with the same 20 aliases and linking all 21 words: a correct graph, fast', async () => {
    await clear();
    const aliases = Array.from({ length: 20 }, (_, k) => `hub alias ${k}`);
    const body = ['[[hub]]', ...aliases.map((a) => `[[${a}]]`)].join(' ');
    await d.admin.query(`insert into nyx.pages (place, owner_user, title, aliases, body) select 'mine', $1, 'hub', $2, $3 from generate_series(1, 2000)`, [dw.ben, aliases, body]);
    await d.admin.query('vacuum analyze nyx.pages');
    const { r, ms } = await timed(dben, '/api/graph');
    expect(ms).toBeLessThan(2500);
    expect(r.status).toBe(200); expect(r.json.nodes).toHaveLength(2000);
    // every page's links resolve to one winner (title before alias, then newest, then id); graph edges are exactly that
    const win = (await withUser(d.app, dw.ben, (c) => c.query("select links from nyx.resolve_links($1, 'mine', null)", [body]))).rows[0].links as { id: string }[];
    expect(new Set(win.map((x) => x.id)).size).toBe(1);
    expect(r.json.edges).toHaveLength(2000);
    expect(new Set(r.json.edges.map((e: any) => e.to))).toEqual(new Set([win[0].id]));
    expect(new Set(r.json.edges.map((e: any) => e.from)).size).toBe(2000);
  }, 120_000);
  it('just over the word cap (50,001 link words, 1,000 pages): 422 too_large; just under it the counts say so', async () => {
    await clear();
    await d.admin.query(
      `insert into nyx.pages (place, owner_user, title, body) select 'mine', $1, 'W ' || i,
         (select string_agg('[[x' || i || '_' || j || ']]', '') from generate_series(1, case when i = 1 then 51 else 50 end) j) from generate_series(1, 1000) i`, [dw.ben]);
    const w1 = (await dben.get('/api/graph')).json.error;
    expect(w1.code).toBe('too_large'); expect(w1.counts.link_words).toBe(50_001); expect(w1.max.link_words).toBe(50_000);
    await d.admin.query("update nyx.pages set body = '[[x]]' where title = 'W 1'"); // 49,950 words now: not refused for size
    expect((await dben.get('/api/graph')).status).not.toBe(422);
  }, 60_000);
  it('just over the long-text cap (5 MB of pages of 5,000 bytes or more): 422 too_large; just under it, 200', async () => {
    await clear();
    await d.admin.query(`insert into nyx.pages (place, owner_user, title, body) select 'mine', $1, 'L ' || i, repeat('a', 5001) from generate_series(1, 1000) i`, [dw.ben]);
    const l1 = (await dben.get('/api/graph')).json.error; expect(l1.code).toBe('too_large'); // 5,001,000 bytes
    await d.admin.query("update nyx.pages set body = repeat('a', 4999) where title = 'L 1'"); // 4,999,000 + 999 x 5,001... still over: make them fit
    await d.admin.query("update nyx.pages set body = repeat('a', 4999)");
    expect((await dben.get('/api/graph')).status).toBe(200);   // under 5,000 bytes each: not long pages at all
  }, 60_000);
  it('more than 10,000 pages: 422 too_large at once, with the counts', async () => {
    await clear();
    await d.admin.query(`insert into nyx.pages (place, owner_user, title, body) select 'mine', $1, 'Many ' || i, 'x' from generate_series(1, 10001) i`, [dw.ben]);
    const { r, ms } = await timed(dben, '/api/graph');
    expect(r.status).toBe(422); expect(r.json.error.code).toBe('too_large'); expect(r.json.error.counts.pages).toBe(10001); expect(ms).toBeLessThan(2500);
    expect((await dben.get('/api/graph?place=company')).status).toBe(200); // a narrower ask is fine
    await clear();
  }, 120_000);

  it('a statement timeout is 503 graph_slow with retry-after 5, not too_large (in the size check and in the answer itself)', async () => {
    await clear();
    await d.admin.query(`insert into nyx.pages (place, owner_user, title, body) select 'mine', $1, 'Slow ' || i, '[[Slow 1]]' from generate_series(1, 300) i`, [dw.ben]);
    // Only the graph's own query is made to time out: it is replaced by a 1 s sleep under a 1 ms timeout, so it fails the same way every time.
    // Nothing else is touched (sign-in, the session, the caller's facts all use the unchanged pool), and the connection gets its own query back on release.
    const hit = { size: false, answer: false };
    const pool = {
      connect: async () => {
        const c = await d.app.connect(); const orig = c.query; const q = c.query.bind(c); const rel = c.release.bind(c);
        (c as any).release = (e?: any) => { (c as any).query = orig; (c as any).release = rel; rel(e); };
        (c as any).query = async (...a: any[]) => {
          const sql = String(a[0]);
          const which = /long_bytes/.test(sql) ? 'size' : /^\s*with s as \(/.test(sql) ? 'answer' : null;
          if (which && mode === which) {
            hit[which] = true;
            await (q as any)("select set_config('statement_timeout', '1', true)");
            return (q as any)('select pg_sleep(1)');
          }
          return (q as any)(...a);
        };
        return c;
      },
      query: (...a: any[]) => (d.app.query as any)(...a),
    };
    let mode: 'size' | 'answer' | 'none' = 'size';
    const a = await startApi({ app: pool } as unknown as TestDb);
    try {
      const c = new Client(a); c.cookie = dben.cookie; // already signed in, through the normal server
      for (const m of ['size', 'answer'] as const) {
        mode = m;
        const r = await c.get('/api/graph');
        expect(hit[m], m).toBe(true);
        expect(r.status, `${m} ${r.text}`).toBe(503); expect(r.json.error.code).toBe('graph_slow'); expect(r.json.error.message).toBe('Try again in a moment.'); expect(r.headers.get('retry-after')).toBe('5');
      }
      mode = 'none';
      expect((await c.get('/api/graph')).status).toBe(200); // the turn is free again and nothing was left behind
    } finally { await a.close(); }
    expect((await dben.get('/api/graph')).status).toBe(200);
  });
  it('a graph call has a 2 s statement timeout', async () => {
    const seen: unknown[] = []; const sizeSql: string[] = [];
    const pool = {
      connect: async () => {
        const c = await d.app.connect(); const orig = c.query; const q = c.query.bind(c); const rel = c.release.bind(c);
        (c as any).release = (e?: any) => { (c as any).query = orig; (c as any).release = rel; rel(e); };
        (c as any).query = (...a: any[]) => { if (/statement_timeout/.test(String(a[0]))) seen.push(a[1]?.[0]); if (/long_bytes/.test(String(a[0]))) sizeSql.push(String(a[0])); return (q as any)(...a); };
        return c;
      },
      query: (...a: any[]) => (d.app.query as any)(...a),
    };
    const a = await startApi({ app: pool } as unknown as TestDb);
    try {
      const c = await new Client(a).signIn('ben');
      seen.length = 0; await c.get('/api/graph'); expect(seen).toContain('2000');
      // the size check takes the stored size (octet_length) and never reads a body
      expect(sizeSql.length).toBeGreaterThan(0); expect(sizeSql[0]).toMatch(/octet_length\(p\.body\)/); expect(sizeSql[0]).not.toMatch(/[^_]length\(p\.body\)/);
      seen.length = 0; await c.get('/api/me'); expect(seen).toContain('5000'); expect(seen).not.toContain('2000');
    } finally { await a.close(); }
  });

  // Heavy: run under the heavy lock with NYX_HEAVY_TESTS=1 (under flock on the heavy lock file). Without the variable it is skipped.
  it.skipIf(!process.env.NYX_HEAVY_TESTS)('just under every cap (10,000 pages, under 50,000 words, under 5 MB of long text): 200, well inside 2 s, five times in a row', { timeout: 180_000 }, async () => {
    await clear();
    // The worst mix for the cost: 10,000 pages, 49,100 link words, most of them distinct and resolving to nothing (each distinct word is a lookup),
    // some resolving; 900 pages of about 5,250 characters (4.7 MB of long text) that are read link by link.
    await d.admin.query(
      `insert into nyx.pages (place, owner_user, title, body)
       select 'mine', $1, 'Cap ' || lpad(i::text, 5, '0'),
              '[[Cap ' || lpad(((i * 7) % 10000)::text, 5, '0') || ']] '
              || (select string_agg('[[none ' || i || ' ' || s || ']]', ' ') from generate_series(1, case when i < 9100 then 4 else 3 end) s)
              || case when i < 9100 then '' else ' ' || repeat('padding text here. ', 270) end
         from generate_series(0, 9999) i`, [dw.ben]);
    await d.admin.query('vacuum analyze nyx.pages');
    const sz = (await d.admin.query("select count(*)::int n, sum(cardinality(link_targets))::int w, sum(octet_length(body)) filter (where octet_length(body) >= 5000)::int b from nyx.pages")).rows[0];
    expect(sz.n).toBe(10_000); expect(sz.w).toBeLessThan(100_000); expect(sz.w).toBeGreaterThan(45_000); expect(sz.b).toBeLessThan(5_000_000); expect(sz.b).toBeGreaterThan(4_500_000);
    const times: number[] = [];
    for (let i = 0; i < 5; i++) { const { r, ms } = await timed(dben, '/api/graph'); expect(r.status, `run ${i} ${r.text} ${Math.round(ms)}`).toBe(200); times.push(ms); }
    process.stderr.write(`just under the caps, ms: ${times.map((x) => Math.round(x)).join(' ')}\n`);
    expect(Math.max(...times)).toBeLessThan(2000);
    await clear();
  });

  describe('on 2,000 pages and 10,000 links', () => {
    beforeAll(async () => {
      await clear();
      await d.admin.query(
        `insert into nyx.pages (place, owner_user, team_id, title, body, source, source_date, checked_date, review_by)
         select 'team', $1, $2, 'Node ' || lpad(i::text, 4, '0'),
                (select string_agg('[[Node ' || lpad((((i + s) % 2000))::text, 4, '0') || ']]', ' ') from unnest(array[1, 7, 31, 127, 501]) s), 'handbook', $3, $3, $4
           from generate_series(0, 1999) i`, [dw.ana, dw.atlas, PAST, FUTURE]);
      await d.admin.query('vacuum analyze nyx.pages');
    }, 120_000);
    it('a second call while one runs gets 429 busy at once; the next one after is served', async () => {
      const calls = await Promise.all(Array.from({ length: 6 }, () => timed(dben, '/api/graph')));
      const st = calls.map((x) => x.r.status).sort();
      expect(st.every((x) => x === 200 || x === 429)).toBe(true); expect(st.filter((x) => x === 200).length).toBeGreaterThanOrEqual(1); expect(st.filter((x) => x === 429).length).toBeGreaterThanOrEqual(3); // one runs; the calls that arrive meanwhile are refused
      const busy = calls.find((x) => x.r.status === 429)!;
      expect(busy.r.json.error.code).toBe('busy'); expect(busy.r.headers.get('retry-after')).toBe('2'); expect(busy.ms).toBeLessThan(1000);
      expect((await dben.get('/api/graph')).status).toBe(200);
      // each person has their own turn: another person is not held back by ben's call
      const both = await Promise.all([timed(dben, '/api/graph'), timed(dcleo, '/api/graph')]);
      expect(both.map((x) => x.r.status)).toEqual([200, 200]);
    });
    it('a refused call does not hold the turn', async () => {
      expect((await dben.get('/api/graph?limit=0')).status).toBe(422);
      expect((await dben.get('/api/graph')).status).toBe(200);
      expect((await dben.get(`/api/graph?place=team:${dw.atlas}`)).status).toBe(200);
    });
    it("another person's /api/me stays fast while ben floods", async () => {
      let stop = false; let ok = 0; let busy = 0;
      const flood = (async () => { while (!stop) { const rs = await Promise.all(Array.from({ length: 8 }, () => dben.get('/api/graph'))); for (const r of rs) { if (r.status === 200) ok++; else if (r.status === 429) busy++; } } })();
      const lat: number[] = [];
      for (let i = 0; i < 15; i++) { const { r, ms } = await timed(dcleo, '/api/me'); expect(r.status).toBe(200); lat.push(ms); }
      stop = true; await flood;
      expect(ok).toBeGreaterThan(0); expect(busy).toBeGreaterThan(0);
      expect(Math.max(...lat)).toBeLessThan(1000);
    }, 60_000);
  });
});
