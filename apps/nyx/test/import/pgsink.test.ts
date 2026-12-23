import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import type pg from 'pg';
import { cpSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDb, seedWorld, as, type TestDb, type World } from '../helpers.ts';
import { ImportError } from '../../src/import/common.ts';
import { CHUNK, runImport } from '../../src/import/plan.ts';
import { PgSink, resolveUser, RUN_PREFIX } from '../../src/import/pgsink.ts';
import { withUser } from '../../src/db.ts';
import { searchPages } from '../../src/search.ts';
import { cleanupWikis, makeStudioWiki, makeWiki } from './util.ts';

// These need a Postgres that is ALREADY answering on 127.0.0.1:55432 (see test/helpers.ts). Without one they are skipped:
// the report says NOT RUN. Nothing here starts a database.
const up = await new Promise<boolean>((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port: Number(new URL(process.env.NYX_TEST_ADMIN_URL ?? 'postgres://x@127.0.0.1:55432').port) });
  const done = (v: boolean) => { s.destroy(); resolve(v); };
  s.setTimeout(500, () => done(false));
  s.once('connect', () => done(true));
  s.once('error', () => done(false));
});

const FIXTURE = makeStudioWiki();
const copy = () => { const r = makeWiki(); cpSync(FIXTURE, r, { recursive: true }); return r; };

describe.skipIf(!up)('wiki importer: Postgres write path', () => {
  let db: TestDb; let w: World;
  beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); });
  afterAll(async () => { cleanupWikis(); await db.drop(); });

  const sinkFor = (uid: string, o: { importId?: string; wiki?: string } = {}) => new PgSink(db.app, uid, { wiki: 'studio', ...o });
  const imp = (root: string, uid: string, apply = true) => runImport(root, sinkFor(uid), { apply });
  const pagesOf = async (uid: string) => (await db.admin.query(
    `select id, place, title, aliases, body, version, status, source, source_kind, source_id, created_at, updated_at, checked_date, review_by
       from nyx.pages where owner_user = $1 and source_kind = 'wiki' order by source_id`, [uid])).rows;
  // source_id is '<wiki>/<path>': the tests below say 'key' for the path inside the folder, in the default wiki 'studio'
  const page = async (uid: string, key: string, wiki = 'studio') => (await pagesOf(uid)).find((p) => p.source_id === `${wiki}/${key}`)!;
  const runRows = async (uid: string) => (await db.admin.query('select run_id, result from nyx.runs where user_id = $1 and run_id like $2 order by at, run_id', [uid, `${RUN_PREFIX}%`])).rows;

  it('creates the person\'s own pages with provenance, the file\'s dates, exact body; links untouched', async () => {
    const root = copy();
    const p = await imp(root, w.ana);
    expect(p.counts).toMatchObject({ create: 28, written: 28, failed: 0 });
    const rows = await pagesOf(w.ana);
    expect(rows).toHaveLength(28);
    for (const r of rows) { expect(r.place).toBe('mine'); expect(r.source_kind).toBe('wiki'); expect(r.status).toBe('current'); expect(r.source).toBe(`wiki: ${r.source_id.slice('studio/'.length)}`); expect(r.version).toBe(1); }
    const home = await page(w.ana, 'Home.md');
    expect(home.title).toBe('Studio wiki home');
    expect(home.aliases).toEqual(['Home', 'Start here']);
    expect(home.body).toContain('[[Visitor tours|how tours run]]');
    expect(new Date(home.created_at).toISOString()).toBe('2025-01-05T00:00:00.000Z');
    expect(new Date(home.updated_at).toISOString()).toBe('2025-03-01T00:00:00.000Z');
    expect(home.source_id).toBe('studio/Home.md'); // <wiki>/<path>
    expect(home.checked_date).toBe('2025-03-01'); // the note's updated date, insert only
    // review_by: the later of updated + 180 days (2025-08-28) and the import day + 30 days
    expect((await db.admin.query(`select ($1::date = (now() at time zone 'utc')::date + 30) as ok`, [home.review_by])).rows[0].ok).toBe(true);
    expect((await page(w.ana, 'kiln/kiln-schedule.md')).aliases).toEqual(['kiln-schedule']); // file-name alias
    expect((await db.admin.query(`select count(*)::int n from nyx.pages where source_kind = 'wiki' and (owner_user <> $1 or place <> 'mine')`, [w.ana])).rows[0].n).toBe(0);
  });

  it('second run changes nothing: no writes, no new run rows, versions the same; a dry run too', async () => {
    const root = copy();
    await imp(root, w.cleo);
    const before = JSON.stringify(await pagesOf(w.cleo));
    const runsBefore = (await runRows(w.cleo)).length;
    const again = await imp(root, w.cleo);
    expect(again.counts).toMatchObject({ unchanged: 28, create: 0, update: 0, written: 0 });
    const dry = await imp(root, w.cleo, false);
    expect(dry.counts).toMatchObject({ unchanged: 28, written: 0 });
    expect(JSON.stringify(await pagesOf(w.cleo))).toBe(before);
    expect((await runRows(w.cleo)).length).toBe(runsBefore);
  });

  describe('changes', () => {
    it('changed file + untouched page -> updated; the version recorded is the one after our own write', async () => {
      const root = makeWiki({ 'n.md': '---\ntitle: New name\naliases: [one]\n---\nfirst' });
      const uid = w.ana;
      await imp(root, uid);
      const v1 = (await page(uid, 'n.md')).version;
      writeFileSync(join(root, 'n.md'), '---\ntitle: New name\naliases: [two]\n---\nsecond');
      const p = await imp(root, uid);
      expect(p.counts).toMatchObject({ update: 1, written: 1, left_edited: 0 });
      const after = await page(uid, 'n.md');
      expect(after.body).toBe('second');
      expect(after.version).toBeGreaterThan(v1);
      expect(after.aliases).toEqual(['one', 'n', 'two']); // union: nothing the page had is dropped
      const again = await imp(root, uid);
      expect(again.counts).toMatchObject({ unchanged: 1, left_edited: 0, update: 0, written: 0 });
      expect((await page(uid, 'n.md')).version).toBe(after.version);
    });

    it('changed file + edited by the person -> left alone and counted', async () => {
      const root = makeWiki({ 'e.md': '# E\n\nfirst' });
      const uid = w.ben;
      await imp(root, uid);
      await as(db, uid, `update nyx.pages set body = 'my edit' where owner_user = $1 and source_id = 'studio/e.md'`, [uid]);
      writeFileSync(join(root, 'e.md'), '# E\n\nsecond');
      const p = await imp(root, uid);
      expect(p.counts).toMatchObject({ left_edited: 1, update: 0, written: 0 });
      expect((await page(uid, 'e.md')).body).toBe('my edit');
    });

    it('an archived page stays archived: counted "archived", never created or changed, no bring_back anywhere', async () => {
      const root = makeWiki({ 'a.md': '# A\n\nfirst', 'b.md': '# B\n\nfirst' });
      const uid = w.cleo;
      await imp(root, uid);
      await as(db, uid, `update nyx.pages set status = 'archived' where owner_user = $1 and source_id = 'studio/a.md'`, [uid]);
      const frozen = await page(uid, 'a.md');
      writeFileSync(join(root, 'a.md'), '# A\n\nchanged');
      const log: string[] = [];
      const spy = { connect: async () => { const c = await db.app.connect(); const q = c.query.bind(c) as (...a: unknown[]) => unknown; (c as unknown as { query: unknown }).query = (...a: unknown[]) => { log.push(JSON.stringify(a)); return q(...a); }; return c; } } as unknown as pg.Pool;
      const p = await runImport(root, new PgSink(spy, uid, { wiki: 'studio' }), { apply: true });
      expect(p.counts).toMatchObject({ left_archived: 1, create: 0, update: 0, written: 0, unchanged: 1 });
      expect(await page(uid, 'a.md')).toEqual(frozen);
      expect(log.length).toBeGreaterThan(0);
      expect(log.join('\n')).not.toContain('bring_back');
    });

    it('a file gone from the folder: nothing happens to its page', async () => {
      const root = makeWiki({ 'g.md': '# G\n\nx', 'h.md': '# H\n\nx' });
      const uid = w.ana;
      await imp(root, uid);
      const before = await page(uid, 'g.md');
      const { rmSync } = await import('node:fs');
      rmSync(join(root, 'g.md'));
      const p = await imp(root, uid);
      expect(p.counts.gone).toBeGreaterThanOrEqual(1); // this person's other pages are not in this folder either
      expect(p.counts.written).toBe(0);
      expect(await page(uid, 'g.md')).toEqual(before);
    });
  });

  describe('header keys and superseded notes', () => {
    const hdr = (lines: string[], body = 'text') => `---\n${lines.join('\n')}\n---\n${body}`;
    const found = async (uid: string, q: string) => (await withUser(db.app, uid, (c) => searchPages(c, q))).map((h) => h.title);
    it('a superseded note is imported archived through the core, is not found by search, and a second run changes nothing', async () => {
      const uid = w.ben;
      const root = makeWiki({ 'old.md': hdr(['title: Zebra firing plan', 'status: superseded'], 'zebra firing details'), 'live.md': hdr(['title: Zebra live plan'], 'zebra firing details') });
      const first = await imp(root, uid);
      expect(first.counts).toMatchObject({ archive_on_insert: 1, written: 2 });
      expect((await page(uid, 'old.md')).status).toBe('archived');
      expect((await page(uid, 'live.md')).status).toBe('current');
      expect(await found(uid, 'zebra firing')).toEqual(['Zebra live plan']); // archived pages do not come up
      const before = JSON.stringify(await pagesOf(uid));
      const runs = (await runRows(uid)).length;
      const second = await imp(root, uid);
      expect(second.counts).toMatchObject({ left_archived: 1, unchanged: 1, written: 0, create: 0, update: 0 });
      expect(JSON.stringify(await pagesOf(uid))).toBe(before);
      expect((await runRows(uid)).length).toBe(runs);
      const third = await imp(root, uid);
      expect(third.counts).toMatchObject({ written: 0 });
    });
    it('a live page whose file becomes superseded is archived when untouched; one the person edited is not', async () => {
      const uid = w.cleo;
      const root = makeWiki({ 'x.md': hdr(['title: Yak plan one', 'status: active'], 'yak'), 'y.md': hdr(['title: Yak plan two', 'status: active'], 'yak') });
      await imp(root, uid);
      await as(db, uid, `update nyx.pages set body = 'yak mine' where owner_user = $1 and source_id = 'studio/y.md'`, [uid]);
      writeFileSync(join(root, 'x.md'), hdr(['title: Yak plan one', 'status: superseded'], 'yak'));
      writeFileSync(join(root, 'y.md'), hdr(['title: Yak plan two', 'status: superseded'], 'yak'));
      const p = await imp(root, uid);
      expect(p.counts).toMatchObject({ archive_on_update: 1, update: 1, left_edited: 1, written: 1 });
      expect((await page(uid, 'x.md')).status).toBe('archived');
      expect((await page(uid, 'y.md')).status).toBe('current');
      expect(await found(uid, 'yak')).toEqual(['Yak plan two']);
      // and the archived one is left alone from now on, edited or not
      const again = await imp(root, uid);
      expect(again.counts).toMatchObject({ left_archived: 1, written: 0 });
    });
  });

  describe('wiki ids', () => {
    it('a page with this key that we did not stamp is left alone', async () => {
      const uid = w.ben;
      await db.admin.query(`insert into nyx.pages (place, owner_user, title, body, source_kind, source_id) values ('mine', $1, 'Mine', 'hand made', 'wiki', 'handmade/u.md')`, [uid]);
      const root = makeWiki({ 'u.md': '# U\n\nfrom file' });
      const p = await runImport(root, sinkFor(uid, { wiki: 'handmade' }), { apply: true });
      expect(p.counts).toMatchObject({ left_edited: 1, written: 0 });
      expect((await page(uid, 'u.md', 'handmade')).body).toBe('hand made');
    });
  });

  describe('crash safety', () => {
    it('a chunk that fails to commit leaves no pages and no state; the re-run finishes without touching the rest', async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < CHUNK + 10; i++) files[`c${String(i).padStart(3, '0')}.md`] = `# C${i}\n\ntext ${i}`;
      const root = makeWiki(files);
      const uid = w.ben;
      const before = (await pagesOf(uid)).length;
      // Sabotage the second chunk: its run row already exists, so its transaction cannot commit (as after a crash mid-chunk).
      await db.admin.query('insert into nyx.runs (user_id, run_id) values ($1, $2)', [uid, `${RUN_PREFIX}crash1:1`]);
      const first = await runImport(root, sinkFor(uid, { importId: 'crash1' }), { apply: true });
      expect(first.counts).toMatchObject({ written: CHUNK, failed: 10 });
      expect((await pagesOf(uid)).length).toBe(before + CHUNK);
      const kept = JSON.stringify((await pagesOf(uid)).filter((p) => p.source_id.startsWith('studio/c0')));
      const second = await runImport(root, sinkFor(uid), { apply: true });
      expect(second.counts).toMatchObject({ unchanged: CHUNK, create: 10, written: 10, update: 0, left_edited: 0 });
      const after = (await pagesOf(uid)).filter((p) => p.source_id.startsWith('studio/c0'));
      expect(after).toHaveLength(CHUNK + 10);
      expect(JSON.stringify(after.slice(0, CHUNK))).toBe(kept);
    });
  });

  describe('only the person\'s own pages', () => {
    it('two people import the same paths: each gets their own pages, neither touches the other', async () => {
      const root = makeWiki({ 'same.md': '# Same\n\nbody one', 'other.md': '# Other\n\nbody' });
      await imp(root, w.ana);
      const anaBefore = JSON.stringify(await pagesOf(w.ana));
      const p = await imp(root, w.ben);
      expect(p.counts).toMatchObject({ create: 2, written: 2 }); // ben saw nothing of ana's
      writeFileSync(join(root, 'same.md'), '# Same\n\nbody two');
      await imp(root, w.ben);
      expect((await page(w.ben, 'same.md')).body).toBe('# Same\n\nbody two'); // the body is kept exactly as written, H1 included
      expect(JSON.stringify(await pagesOf(w.ana))).toBe(anaBefore); // ana's pages are exactly as they were
      expect((await sinkFor(w.cleo).existing()).some((e) => e.key === 'same.md')).toBe(false);
    });

    it('a company or team page with the same source is never read or written', async () => {
      const root = makeWiki({ 'wiki-co.md': '# Co\n\nfrom the wiki', 'wiki-tm.md': '# Tm\n\nfrom the wiki' });
      const co = (await db.admin.query(
        `insert into nyx.pages (place, owner_user, title, body, source, source_date, source_kind, source_id)
         values ('company', $1, 'Company page', 'company body', 'handbook', '2025-01-01', 'wiki', 'studio/wiki-co.md') returning id`, [w.dev])).rows[0].id as string;
      const tm = (await db.admin.query(
        `insert into nyx.pages (place, owner_user, team_id, title, body, source, source_date, source_kind, source_id)
         values ('team', $1, $2, 'Team page', 'team body', 'handbook', '2025-01-01', 'wiki', 'studio/wiki-tm.md') returning id`, [w.ana, w.atlas])).rows[0].id as string;
      const snap = async () => JSON.stringify((await db.admin.query('select id, title, body, version, status, aliases from nyx.pages where id = any($1) order by id', [[co, tm]])).rows);
      const before = await snap();
      // The sink only looks at this person's 'mine' pages, so it reports nothing for either.
      const existing = await sinkFor(w.ana).existing();
      expect(existing.some((e) => e.key === 'wiki-co.md' || e.key === 'wiki-tm.md')).toBe(false);
      // ana owns the team page with that source, so her own copy of wiki-tm.md cannot be made: skipped and counted, not overwritten.
      const p = await runImport(root, sinkFor(w.ana), { apply: true });
      expect(p.counts).toMatchObject({ create: 2, written: 1, changed_since_plan: 1 });
      expect(await snap()).toBe(before);
      const ben = await runImport(root, sinkFor(w.ben), { apply: true });
      expect(ben.counts).toMatchObject({ create: 2, written: 2 });
      expect(await snap()).toBe(before);
    });
  });

  describe('the person', () => {
    it('unknown and disabled users are refused with one code', async () => {
      await expect(resolveUser(db.app, 'nobody')).rejects.toThrow(new ImportError('user_refused'));
      await expect(resolveUser(db.app, 'dev')).rejects.toThrow(new ImportError('user_refused'));
    });
    it('the admin login is refused: writes only ever go through nyx_app', async () => {
      await expect(resolveUser(db.admin, 'ana')).rejects.toThrow(new ImportError('wrong_role'));
    });
  });
});
