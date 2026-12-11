import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addPage, createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';
import pg from 'pg';
import { makePool, withUser } from '../src/db.ts';

const ROOT = join(import.meta.dirname, '..');
let db: TestDb; let w: World; let api: Api; let ana: Client; let ben: Client;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben');
}, 180_000);
afterAll(async () => { await api.close(); await db.drop(); });

const linkBody = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `[[${prefix}${i + 1}]]`).join(' ');

describe('S1: link resolution cost', () => {
  it('a body with thousands of distinct links reads fast with 2,500 pages present, and says the links were cut', { timeout: 60_000 }, async () => {
    await db.admin.query(
      `insert into nyx.pages (place, owner_user, title, one_line, aliases, body, source, source_date, checked_date, review_by)
       select 'company', $1, 'Filler ' || g, 'x', array['filler alias ' || g], 'text', 'handbook', '2001-01-01', '2001-01-01', '2999-12-31' from generate_series(1, 2500) g`, [w.ana]);
    await db.admin.query('analyze nyx.pages');
    const made = await ben.post('/api/pages', { title: 'Index of nothing', one_line: 'many links', body: linkBody('missing ', 3000) });
    expect(made.status).toBe(201);
    const t = Date.now();
    const r = await ben.get(`/api/pages/${made.json.page.id}`);
    const ms = Date.now() - t;
    expect(r.status).toBe(200);
    expect(ms).toBeLessThan(1500);
    expect(r.json.links_cut).toBe(true);
    expect(r.json.links_total).toBe(3000);
  });
  it('the cap is 1,000 distinct targets: the first 1,000 by appearance resolve, the rest stay plain words; links_cut and links_total say so', { timeout: 60_000 }, async () => {
    await db.admin.query(
      `insert into nyx.pages (place, owner_user, title, one_line, body, source, source_date, checked_date, review_by)
       select 'company', $1, 'Cut ' || g, 'x', 'text', 'handbook', '2001-01-01', '2001-01-01', '2999-12-31' from generate_series(1, 1100) g`, [w.ana]);
    const made = await ben.post('/api/pages', { title: 'Index', one_line: 'cap', body: linkBody('Cut ', 1100) });
    const r = (await ben.get(`/api/pages/${made.json.page.id}`)).json;
    expect(r.links).toHaveLength(1000);
    expect(r.links[0].raw).toBe('Cut 1'); expect(r.links[999].raw).toBe('Cut 1000');
    expect(r.links_cut).toBe(true); expect(r.links_total).toBe(1100);
  });
  it('under the cap nothing is cut and the fields are absent', async () => {
    await addPage(db, { place: 'company', owner: w.ana, title: 'Small target one' }); await addPage(db, { place: 'company', owner: w.ana, title: 'Small target two' });
    const made = await ben.post('/api/pages', { title: 'Small', one_line: 's', body: 'See [[Small target one]] and [[Small target two|two]] and [[Small target one]].' });
    const r = (await ben.get(`/api/pages/${made.json.page.id}`)).json;
    expect(r.links.map((l: any) => l.raw)).toEqual(['Small target one', 'Small target two|two']);
    expect(r.links_cut).toBeUndefined(); expect(r.links_total).toBeUndefined();
  });
  it('app queries run with a statement_timeout of 5 s, set per transaction; it is cancelled with 57014', { timeout: 20_000 }, async () => {
    const shown = await withUser(db.app, w.ben, async (c) => (await c.query('show statement_timeout')).rows[0].statement_timeout);
    expect(shown).toBe('5s');
    await expect(withUser(db.app, w.ben, (c) => c.query('select pg_sleep(7)'))).rejects.toMatchObject({ code: '57014' });
    // the connection is clean again afterwards
    expect(await withUser(db.app, w.ben, async (c) => (await c.query('show statement_timeout')).rows[0].statement_timeout)).toBe('5s');
  });
  it('a query cancelled by the timeout answers 500 in the error shape', async () => {
    const calls: string[] = [];
    const fake = { connect: async () => ({
      query: async (sql: string) => {
        calls.push(sql);
        if (/session_lookup/.test(sql)) return { rows: [{ u: w.ben }] };
        if (/nyx\.users/.test(sql)) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    }) };
    const a = await startApi({ app: fake } as unknown as TestDb);
    try {
      const c = new Client(a); c.cookie = `nyx_dev=${'A'.repeat(43)}`;
      const r = await c.get('/api/me');
      expect(r.status).toBe(500);
      expect(r.json).toEqual({ error: { code: 'server_error', message: expect.any(String) } });
    } finally { await a.close(); }
  });
});

describe('one read rule: the definer functions only look words up; the pages policy decides what is seen', () => {
  const rank = (p: string) => (p === 'mine' ? 0 : p === 'team' ? 1 : 2);
  const keyOf = (raw: string) => raw.split('|')[0].replace(/^[ \t\r]+|[ \t\r]+$/g, '').toLowerCase();
  // The reference: read every page the person can see with a plain query (RLS), then resolve in code by the documented rule.
  async function visible(user: string) {
    return withUser(db.app, user, async (c) => (await c.query("select id, title, aliases, place, team_id, owner_user, updated_at, (extract(epoch from updated_at) * 1000000)::bigint::text as us, link_targets, body from nyx.pages where status = 'current' and page_type = 'page'")).rows as any[]);
  }
  const winner = (vis: any[], src: { place: string; team_id: string | null }, key: string) => {
    const ok = vis.filter((q) => (q.title.toLowerCase() === key || q.aliases.some((a: string) => a.toLowerCase() === key)) &&
      (src.place === 'team' ? (q.place === 'team' && q.team_id === src.team_id) || q.place === 'company' : src.place === 'company' ? q.place === 'company' : true));
    ok.sort((x, y) => rank(x.place) - rank(y.place) || Number(y.title.toLowerCase() === key) - Number(x.title.toLowerCase() === key) ||
      (BigInt(y.us) > BigInt(x.us) ? 1 : BigInt(y.us) < BigInt(x.us) ? -1 : 0) || (x.id < y.id ? -1 : 1)); // microseconds, as the database orders (a JS Date drops them)
    return ok[0]?.id as string | undefined;
  };
  it('the lookups return only ids, the word and the kind', async () => {
    const id = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Lookup shape', aliases: ['lookup alt'] });
    const r = await withUser(db.app, w.cleo, (c) => c.query('select * from nyx.link_candidates($1)', [['lookup shape', 'lookup alt']]));
    expect(r.fields.map((f) => f.name)).toEqual(['page_id', 'key', 'kind']);
    expect(r.rows).toEqual(expect.arrayContaining([{ page_id: id, key: 'lookup shape', kind: 'title' }, { page_id: id, key: 'lookup alt', kind: 'alias' }]));
    const l = await withUser(db.app, w.cleo, (c) => c.query('select * from nyx.linker_candidates($1)', [['lookup shape']]));
    expect(l.fields.map((f) => f.name)).toEqual(['linker_candidates']);
    // with no user set the lookups answer nothing
    expect((await withUser(db.app, null, (c) => c.query('select * from nyx.link_candidates($1)', [['lookup shape']]))).rows).toEqual([]);
    expect((await withUser(db.app, null, (c) => c.query('select * from nyx.linker_candidates($1)', [['lookup shape']]))).rows).toEqual([]);
    // ... yet what cleo is shown is still filtered by the policy
    const rl = await withUser(db.app, w.cleo, async (c) => (await c.query('select links from nyx.resolve_links($1, $2, $3)', ['[[Lookup shape]]', 'mine', null])).rows[0].links);
    expect(rl).toEqual([]);
  });
  it('for every person, resolved links and linked_from equal what a plain RLS query gives', { timeout: 60_000 }, async () => {
    const t = (place: 'mine' | 'team' | 'company', owner: string, title: string, body: string, aliases: string[] = []) =>
      addPage(db, { place, owner, team: place === 'team' ? w.atlas : null, title, body, aliases });
    await t('company', w.ana, 'Drift policy', 'Company rule. See [[drift rules]] and [[Drift house]].', ['drift rules']);
    await t('team', w.ana, 'Drift policy', 'Atlas rule. See [[drift policy]] [[drift rules]] [[drift house]] [[drift mine]].', ['drift house']);
    await t('team', w.ben, 'Drift house', 'Atlas house. [[Drift policy]]');
    await t('mine', w.ana, 'Drift policy', 'Ana private. [[drift policy]] [[drift house]] [[drift mine]]');
    await t('mine', w.ben, 'drift MINE', 'Ben private. [[drift policy]] [[drift house]]', ['drift rules']);
    // G2: tie-breaks inside one place and across places. Inserted oldest first, so updated_at rises with each line.
    await t('company', w.ana, 'Drift tie', 'Older page with the title.');
    await t('company', w.ana, 'Drift tie later', 'Newer page with the same word as an alias.', ['drift tie']);   // alias, NEWER: the title must still win
    await t('company', w.ana, 'Drift dup', 'Older duplicate title.');
    await t('company', w.ben, 'Drift dup', 'Newer duplicate title: most recent wins.');
    await t('company', w.ana, 'Drift far', 'Company title, older.');
    await t('team', w.ana, 'Drift near', 'Atlas alias, newer, nearer place.', ['drift far']);                   // team beats company for a mine / team reader
    await t('mine', w.ana, 'Drift linker mine', 'See [[drift tie]] [[drift dup]] [[drift far]] [[drift tie later]].');
    await t('team', w.ben, 'Drift linker team', 'See [[drift tie]] [[drift dup]] [[drift far]].');
    await t('company', w.ana, 'Drift linker company', 'See [[drift tie]] [[drift dup]] [[drift far]].');
    const tm = await db.admin.query("select title, (extract(epoch from updated_at) * 1000000)::bigint::text as us from nyx.pages where title in ('Drift tie','Drift tie later','Drift dup','Drift far','Drift near') order by updated_at, title");
    expect(tm.rows.length).toBe(6); // times rise in insertion order, so the tests below do exercise "newer"
    expect(new Set(tm.rows.map((r) => r.us)).size).toBe(6);
    await t('mine', w.cleo, 'Drift rules', 'Cleo private. [[drift policy]] [[drift mine]] [[Drift rules|words]]');
    for (const user of [w.ana, w.ben, w.cleo, w.dev]) {
      const vis = await visible(user);
      for (const pg of vis.filter((p) => /drift/i.test(p.title))) {
        const got = await withUser(db.app, user, async (c) => (await c.query('select total, links from nyx.resolve_links($1, $2, $3)', [pg.body, pg.place, pg.team_id])).rows[0]);
        const raws = [...new Set([...pg.body.matchAll(/\[\[([^\[\]\n]+)\]\]/g)].map((m: RegExpMatchArray) => m[1]).filter((r: string) => keyOf(r) !== ''))] as string[];
        const want = raws.slice(0, 1000).map((raw) => ({ raw, id: winner(vis, pg, keyOf(raw)) })).filter((x) => x.id);
        expect(got.total, pg.title).toBe(raws.length);
        expect(got.links, `${user} ${pg.title}`).toEqual(want);
        // linked_from
        const keys = [pg.title.toLowerCase(), ...pg.aliases.map((a: string) => a.toLowerCase())];
        const lf = (await withUser(db.app, user, (c) => c.query('select id from nyx.linked_from($1, 100)', [pg.id]))).rows.map((r) => r.id as string).sort();
        const wantFrom = vis.filter((l) => l.id !== pg.id && (pg.place === 'mine' || l.place !== 'mine') &&
          l.link_targets.some((k: string) => keys.includes(k) && winner(vis, l, k) === pg.id)).map((l) => l.id as string).sort();
        expect(lf, `${user} linked_from ${pg.title}`).toEqual(wantFrom);
      }
    }
  });
});

describe('the trivial pool queries run under a timeout too', () => {
  const recorder = () => {
    const seen: string[] = [];
    const pool = { connect: async () => ({ query: async (sql: string, p?: unknown[]) => { seen.push(`${sql.replace(/\s+/g, ' ').slice(0, 60)}${p ? ' ' + JSON.stringify(p) : ''}`); return { rows: [{ id: null, '?column?': 1 }], rowCount: 1 }; }, release: () => {} }), query: async () => { seen.push('DIRECT pool.query'); return { rows: [{ id: null }] }; } };
    return { seen, pool };
  };
  it('/auth/dev and /healthz never use pool.query directly: a transaction with statement_timeout is set first', async () => {
    const { seen, pool } = recorder();
    const a = await startApi({ app: pool } as unknown as TestDb);
    try {
      await fetch(`${a.base}/auth/dev?user=ben`, { redirect: 'manual' });
      expect(seen.some((x) => x.startsWith('DIRECT'))).toBe(false);
      expect(seen.findIndex((x) => /statement_timeout/.test(x))).toBeGreaterThanOrEqual(0);
      expect(seen.findIndex((x) => /statement_timeout/.test(x))).toBeLessThan(seen.findIndex((x) => /resolve_handle/.test(x)));
      seen.length = 0;
      expect((await fetch(`${a.base}/healthz`)).status).toBe(200);
      expect(seen.some((x) => x.startsWith('DIRECT'))).toBe(false);
      expect(seen.some((x) => /statement_timeout.*2000/.test(x))).toBe(true);
    } finally { await a.close(); }
  });
});

describe('G1: /healthz and the pool when every connection is busy', () => {
  it('with a 1-connection pool whose connection is held, /healthz answers 503 within about 2 s', { timeout: 20_000 }, async () => {
    const pool = new pg.Pool({ connectionString: db.appUrl, max: 1 });
    const held = await pool.connect();
    const a = await startApi({ app: pool } as unknown as TestDb);
    try {
      const t = Date.now();
      const r = await fetch(`${a.base}/healthz`);
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ ok: false, db: 'down' });
      expect(Date.now() - t).toBeLessThan(3500);
    } finally { held.release(); await a.close(); await pool.end(); }
  });
  it('the real pool gives up waiting for a connection after a few seconds', () => {
    const p = makePool(db.appUrl, 1);
    try { expect((p as any).options.connectionTimeoutMillis).toBe(5000); } finally { void p.end(); }
  });
});

describe('N1: NUL characters give 422', () => {
  it('in title, one_line, body, an alias, and the source text', async () => {
    const ok = { title: 'T', one_line: 'o', body: 'b' };
    for (const bad of [{ title: 'a\u0000b' }, { one_line: 'a\u0000b' }, { body: 'a\u0000b' }, { aliases: ['a\u0000b'] }, { source: { text: 'a\u0000b' } }]) {
      const r = await ben.post('/api/pages', { ...ok, ...bad });
      expect(r.status, JSON.stringify(bad)).toBe(422);
    }
    const id = (await ben.post('/api/pages', ok)).json.page.id;
    expect((await ben.put(`/api/pages/${id}`, { base_version: 1, body: 'x\u0000y' })).status).toBe(422);
  });
});

describe('N2: a forged or huge cursor gives 400', () => {
  it('offsets that are too big, negative, fractional or not numbers are all 400; a real cursor still works', async () => {
    for (let i = 0; i < 5; i++) await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: `Cur ${i}` });
    const first = (await ben.get(`/api/places/${w.atlas}/pages?limit=2`)).json;
    expect(first.next_cursor).toEqual(expect.any(String));
    const d = JSON.parse(Buffer.from(first.next_cursor, 'base64url').toString());
    const future = Buffer.from(JSON.stringify({ ...d, t: Date.now() + 10 * 3_600_000 })).toString('base64url');
    expect((await ben.get(`/api/places/${w.atlas}/pages?limit=2&cursor=${future}`)).status).toBe(400);
    for (const o of [1e300, 2 ** 53, 2 ** 40, -1, 1.5, '2']) {
      const forged = Buffer.from(JSON.stringify({ ...d, o })).toString('base64url');
      const r = await ben.get(`/api/places/${w.atlas}/pages?limit=2&cursor=${forged}`);
      expect(r.status, String(o)).toBe(400);
    }
    expect((await ben.get(`/api/places/${w.atlas}/pages?limit=2&cursor=${first.next_cursor}`)).status).toBe(200);
  });
});

describe('N3: the versioning-skip flag is not client-settable', () => {
  it('a session that sets nyx.checking still gets a version bump and a history row; check_page still does not bump', async () => {
    const id = (await ben.post('/api/pages', { title: 'Flag', one_line: 'f', body: 'one' })).json.page.id as string;
    await withUser(db.app, w.ben, async (c) => {
      await c.query("select set_config('nyx.checking', '1', true)");
      await c.query("update nyx.pages set body = 'two' where id = $1", [id]);
    });
    const row = (await db.admin.query('select version, body from nyx.pages where id=$1', [id])).rows[0];
    expect(row).toEqual({ version: 2, body: 'two' });
    expect((await db.admin.query('select count(*)::int n from nyx.page_versions where page_id=$1', [id])).rows[0].n).toBe(2);
    const t = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Checkable', body: 'x' });
    const v = (await db.admin.query('select version from nyx.pages where id=$1', [t])).rows[0].version;
    expect((await ana.post(`/api/pages/${t}/checked`, { base_version: v })).status).toBe(200);
    expect((await db.admin.query('select version from nyx.pages where id=$1', [t])).rows[0].version).toBe(v);
  });
});

describe('F1: no setting can switch off versioning, not even through a definer function', () => {
  it('nyx_app sets nyx.checking, then merges a proposal: the version still bumps, history is written, a stale proposal is refused', async () => {
    const id = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Flag merge', body: 'original' });
    const prop = async (body: string) => (await db.admin.query(`insert into nyx.proposals (page_id, place, team_id, base_version, body, reason, source, source_date, proposer)
      values ($1,'team',$2,1,$3,'r','s','2001-01-01',$4) returning id`, [id, w.atlas, body, w.ben])).rows[0].id as string;
    const p1 = await prop('CHANGED'); const p2 = await prop('STALE');
    await withUser(db.app, w.ana, async (c) => {
      await c.query("select set_config('nyx.checking', '1', true)");
      await c.query('select nyx.merge_proposal($1)', [p1]);
    });
    expect((await db.admin.query('select version, body from nyx.pages where id=$1', [id])).rows[0]).toEqual({ version: 2, body: 'CHANGED' });
    expect((await db.admin.query('select count(*)::int n from nyx.page_versions where page_id=$1', [id])).rows[0].n).toBe(2);
    await expect(withUser(db.app, w.ana, async (c) => {
      await c.query("select set_config('nyx.checking', '1', true)");
      await c.query('select nyx.merge_proposal($1)', [p2]);
    })).rejects.toMatchObject({ code: 'NX409' });
    expect((await db.admin.query('select version, body from nyx.pages where id=$1', [id])).rows[0]).toEqual({ version: 2, body: 'CHANGED' });
  });
  it('the setting is gone from the trigger and from check_page', async () => {
    const src = (await db.admin.query("select string_agg(prosrc, ' ') s from pg_proc where pronamespace = 'nyx'::regnamespace")).rows[0].s as string;
    expect(src).not.toMatch(/nyx\.checking/);
  });
});

describe('N6: signing in again ends the presented old session', () => {
  it('the old cookie stops working, the new one works', async () => {
    const c = await new Client(api).signIn('ben');
    const old = c.cookie!;
    expect((await c.get('/api/me')).status).toBe(200);
    const r = await fetch(`${api.base}/auth/dev?user=ben`, { redirect: 'manual', headers: { cookie: old } });
    expect(r.status).toBe(302);
    const fresh = r.headers.getSetCookie()[0].split(';')[0];
    expect(fresh).not.toBe(old);
    const probe = new Client(api);
    probe.cookie = old; expect((await probe.get('/api/me')).status).toBe(401);
    probe.cookie = fresh; expect((await probe.get('/api/me')).status).toBe(200);
  });
  it('a junk or unknown cookie at sign-in is ignored', async () => {
    const r = await fetch(`${api.base}/auth/dev?user=ben`, { redirect: 'manual', headers: { cookie: 'nyx_dev=junk' } });
    expect(r.status).toBe(302);
  });
});

describe('N7: production defaults', () => {
  it('the Dockerfile sets NODE_ENV=production, and compose keeps the local demo server out of it', () => {
    expect(readFileSync(join(ROOT, 'Dockerfile'), 'utf8')).toMatch(/^ENV NODE_ENV=production$/m);
    expect(readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8')).toMatch(/NODE_ENV:\s*\$\{NODE_ENV:-development\}/);
  });
  const run = (env: Record<string, string>) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const p = spawn(process.execPath, ['src/server.ts'], { cwd: ROOT, env: { PATH: process.env.PATH!, NYX_DATABASE_URL: db.appUrl, NYX_PORT: '0', ...env } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; if (/listening/.test(out)) p.kill(); });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
    setTimeout(() => p.kill(), 8000);
  });
  it('a missing NYX_PUBLIC_URL is fatal unless NYX_DEV=1', { timeout: 20_000 }, async () => {
    const a = await run({});
    expect(a.code).toBe(1); expect(a.out).toMatch(/NYX_PUBLIC_URL/);
    const b = await run({ NYX_DEV: '1' });
    expect(b.out).toMatch(/listening/);
    const c = await run({ NYX_PUBLIC_URL: 'https://nyx.example.com' });
    expect(c.out).toMatch(/listening/);
  });
  it('in production, NYX_PUBLIC_URL must be https', { timeout: 20_000 }, async () => {
    const a = await run({ NODE_ENV: 'production', NYX_PUBLIC_URL: 'http://nyx.example.com' });
    expect(a.code).toBe(1); expect(a.out).toMatch(/https/);
    const b = await run({ NODE_ENV: 'production' });
    expect(b.code).toBe(1); expect(b.out).toMatch(/NYX_PUBLIC_URL/);
    const c = await run({ NODE_ENV: 'production', NYX_PUBLIC_URL: 'https://nyx.example.com', NYX_JWT_KEYS: `k1:${'a'.repeat(43)}`, NYX_COOKIE_KEY: 'b'.repeat(43), NYX_EDGE_KEY: 'e'.repeat(40) });
    expect(c.out).toMatch(/listening/);
  });
});
