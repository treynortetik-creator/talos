import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import type pg from 'pg';
import { cpSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDb, seedWorld, as, type TestDb, type World } from '../helpers.ts';
import { ImportError } from '../../src/import/common.ts';
import { CHUNK, runImport } from '../../src/import/plan.ts';
import { PgSink, resolveUser, RUN_PREFIX } from '../../src/import/pgsink.ts';
import { UserError, nyxRemember } from '../../src/tools.ts';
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

const BASE = { created: '2025-01-01T00:00:00.000Z', updated: '2025-01-01T00:00:00.000Z', checkedDate: null, reviewBy: null, oneLine: null, staleAfter: null, source: 'wiki: x', sourceDate: null, superseded: false };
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

  it('state is in nyx.runs: {source_id: {hash, version_at_import}}, written with the pages', async () => {
    const root = copy();
    await imp(root, w.ben);
    const runs = await runRows(w.ben);
    expect(runs.length).toBeGreaterThan(0);
    const state = Object.assign({}, ...runs.map((r) => r.result.state));
    const home = await page(w.ben, 'Home.md');
    expect(state['studio/Home.md']).toMatchObject({ version_at_import: home.version });
    expect(state['studio/Home.md'].hash).toMatch(/^[0-9a-f]{64}$/);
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
    it('one line, source label with the path, source date and stale_after land on the page', async () => {
      const uid = w.ana;
      const root = makeWiki({ 'h/a.md': hdr(['title: Mapped header page', 'description: The firing plan', 'source: The kiln manual', 'source_date: 2025-02-03', 'stale_after: 2999-03-04', 'type: note'], 'body') });
      const p = await imp(root, uid);
      expect(p.counts).toMatchObject({ create: 1, written: 1, fm_description: 1, fm_source: 1, fm_dropped_notes: 1, fm_dropped_keys: 1 });
      const r = (await db.admin.query(`select one_line, source, source_date::text sd, review_by::text rb, body from nyx.pages where owner_user = $1 and source_id = 'studio/h/a.md'`, [uid])).rows[0];
      expect(r).toEqual({ one_line: 'The firing plan', source: 'The kiln manual (wiki: h/a.md)', sd: '2025-02-03', rb: '2999-03-04', body: 'body' });
    });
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
    it('a file that stops being superseded: the page stays archived, counted, never brought back', async () => {
      const uid = w.ana;
      const root = makeWiki({ 's.md': hdr(['title: Quail plan', 'status: superseded'], 'quail') });
      await imp(root, uid);
      writeFileSync(join(root, 's.md'), hdr(['title: Quail plan', 'status: active'], 'quail changed'));
      const p = await imp(root, uid);
      expect(p.counts).toMatchObject({ left_archived: 1, archived_not_superseded: 1, written: 0 });
      expect((await page(uid, 's.md')).status).toBe('archived');
      expect((await page(uid, 's.md')).body).toBe('quail');
    });
    it('an update with a changed stale_after sets review_by; without one review_by is not touched', async () => {
      const uid = w.ben;
      const root = makeWiki({ 'r1.md': hdr(['title: R one', 'stale_after: 2999-01-01'], 'a'), 'r2.md': hdr(['title: R two'], 'a') });
      await imp(root, uid);
      const r2before = (await page(uid, 'r2.md')).review_by;
      writeFileSync(join(root, 'r1.md'), hdr(['title: R one', 'stale_after: 2999-06-06'], 'a'));
      writeFileSync(join(root, 'r2.md'), hdr(['title: R two'], 'b'));
      await imp(root, uid);
      expect(String((await page(uid, 'r1.md')).review_by).slice(0, 10)).toBe('2999-06-06');
      expect((await page(uid, 'r2.md')).review_by).toEqual(r2before);
    });
  });

  describe('wiki ids', () => {
    it('the same paths in a second wiki do not collide', async () => {
      const root = makeWiki({ 'same.md': '# S\n\nbody' });
      const uid = w.ana;
      await runImport(root, sinkFor(uid, { wiki: 'one' }), { apply: true });
      const p = await runImport(root, sinkFor(uid, { wiki: 'two' }), { apply: true });
      expect(p.counts).toMatchObject({ create: 1, written: 1 });
      expect((await page(uid, 'same.md', 'one'))).toBeTruthy();
      expect((await page(uid, 'same.md', 'two'))).toBeTruthy();
    });
    it('a page whose stamp names another wiki is refused with a count and never touched', async () => {
      const root = makeWiki({ 'f.md': '# F\n\nfirst' });
      const uid = w.cleo;
      await runImport(root, sinkFor(uid, { wiki: 'mine' }), { apply: true });
      // the same page, but its stamp now says it was imported by another wiki
      await db.admin.query('insert into nyx.runs (user_id, run_id, result) values ($1, $2, $3)', [uid, `${RUN_PREFIX}zz:9`,
        JSON.stringify({ kind: 'wiki-import', state: { 'mine/f.md': { hash: 'x', version_at_import: 1, wiki: 'other' } } })]);
      writeFileSync(join(root, 'f.md'), '# F\n\nsecond');
      const before = JSON.stringify(await page(uid, 'f.md', 'mine'));
      const p = await runImport(root, sinkFor(uid, { wiki: 'mine' }), { apply: true });
      expect(p.counts).toMatchObject({ left_foreign_wiki: 1, update: 0, create: 0, written: 0 });
      expect(JSON.stringify(await page(uid, 'f.md', 'mine'))).toBe(before);
    });
    it('a page with this key that we did not stamp is left alone', async () => {
      const uid = w.ben;
      await db.admin.query(`insert into nyx.pages (place, owner_user, title, body, source_kind, source_id) values ('mine', $1, 'Mine', 'hand made', 'wiki', 'handmade/u.md')`, [uid]);
      const root = makeWiki({ 'u.md': '# U\n\nfrom file' });
      const p = await runImport(root, sinkFor(uid, { wiki: 'handmade' }), { apply: true });
      expect(p.counts).toMatchObject({ left_edited: 1, written: 0 });
      expect((await page(uid, 'u.md', 'handmade')).body).toBe('hand made');
    });
  });

  describe('updates: checked date', () => {
    const day = async (uid: string, key: string) => (await db.admin.query(`select checked_date::text d, review_by::text r, current_date::text today from nyx.pages where owner_user = $1 and source_id = $2`, [uid, `studio/${key}`])).rows[0];
    it('an import update sets checked_date to the note\'s updated day, never today, and leaves review_by alone', async () => {
      const uid = w.ana;
      const root = makeWiki({ 'cd.md': '---\nupdated: 2025-03-05\n---\nfirst' });
      await imp(root, uid);
      const before = await day(uid, 'cd.md');
      expect(before.d).toBe('2025-03-05');
      writeFileSync(join(root, 'cd.md'), '---\nupdated: 2025-04-06\n---\nsecond');
      const p = await imp(root, uid);
      expect(p.counts).toMatchObject({ update: 1, written: 1 });
      const after = await day(uid, 'cd.md');
      expect(after.d).toBe('2025-04-06');
      expect(after.d).not.toBe(after.today);
      expect(after.r).toBe(before.r);
    });
    it('an unknown checked date on update keeps the page\'s own', async () => {
      const uid = w.ana;
      const root = makeWiki({ 'cd2.md': '---\nupdated: 2025-03-05\n---\nfirst' });
      await imp(root, uid);
      const sink = sinkFor(uid);
      const ex = await sink.existing();
      const mine = ex.find((e) => e.key === 'cd2.md')!;
      expect(mine).toBeTruthy();
      const out = await sink.write([{ kind: 'update', note: { key: 'cd2.md', title: 'cd2', aliases: [], ...BASE, body: 'changed', hash: 'h2' } }]);
      expect(out).toEqual(['written']);
      expect((await day(uid, 'cd2.md')).d).toBe('2025-03-05');
    });
    it('nyx_remember update is unchanged: today, and no tool argument can set checked_date through it', async () => {
      const uid = w.ana;
      const made = await withUser(db.app, uid, (c) => nyxRemember(c, uid, { action: 'create', title: 'Tool page', body: 'x' }));
      const id = /Saved ([0-9a-f-]{36})/.exec(made)![1];
      await withUser(db.app, uid, (c) => nyxRemember(c, uid, { action: 'update', id, body: 'y', checked_date: '2001-01-01', opts: { checked_date: '2001-01-01' } }));
      const r = (await db.admin.query('select checked_date::text d, current_date::text today, body from nyx.pages where id = $1', [id])).rows[0];
      expect(r.body).toBe('y');
      expect(r.d).toBe(r.today);
    });
  });

  describe('insertMine for ordinary callers', () => {
    it('without the new fields: checked_date is today, source is null, review_by as given', async () => {
      const uid = w.ana;
      const text = await withUser(db.app, uid, (c) => nyxRemember(c, uid, { action: 'create', title: 'Plain page', body: 'x' }));
      const id = /Saved ([0-9a-f-]{36})/.exec(text)![1];
      const r = (await db.admin.query('select checked_date::text d, current_date::text today, source, review_by from nyx.pages where id = $1', [id])).rows[0];
      expect(r.d).toBe(r.today);
      expect(r.source).toBeNull();
      expect(r.review_by).toBeNull();
    });
    it('a null checked_date means null, not today', async () => {
      const root = makeWiki({ 'nodate.md': '# N\n\nx' });
      const uid = w.ana;
      // frontmatter has no date and the file time is unknown: the sink must pass null through
      const sink = sinkFor(uid);
      await sink.existing();
      await sink.write([{ kind: 'create', note: { key: 'nodate.md', title: 'N', aliases: [], ...BASE, body: 'x', hash: 'h' } }]);
      const r = await page(uid, 'nodate.md');
      expect(r.checked_date).toBeNull();
      expect(r.review_by).toBeNull();
      void root;
    });
  });

  describe('errors', () => {
    it('M6: only the tools UserError is stale; any other error is failed', async () => {
      expect(new UserError('x')).toBeInstanceOf(Error);
      const uid = w.ana;
      const sink = sinkFor(uid);
      await sink.existing();
      // an update for a key we hold no stamp for is stale
      const stale = await sink.write([{ kind: 'update', note: { key: 'never.md', title: 'N', aliases: [], ...BASE, body: 'x', hash: 'h' } }]);
      expect(stale).toEqual(['stale']);
      // a database error (a NUL byte in text is refused by Postgres) is failed
      const failed = await sink.write([{ kind: 'create', note: { key: 'bad.md', title: 'B', aliases: [], ...BASE, body: 'a\u0000b', hash: 'h' } }]);
      expect(failed).toEqual(['failed']);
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
    it('a known, enabled user resolves', async () => expect(await resolveUser(db.app, 'ana')).toBe(w.ana));
    it('unknown and disabled users are refused with one code', async () => {
      await expect(resolveUser(db.app, 'nobody')).rejects.toThrow(new ImportError('user_refused'));
      await expect(resolveUser(db.app, 'dev')).rejects.toThrow(new ImportError('user_refused'));
    });
    it('the admin login is refused: writes only ever go through nyx_app', async () => {
      await expect(resolveUser(db.admin, 'ana')).rejects.toThrow(new ImportError('wrong_role'));
    });
    it('a sink that was not told what exists yet refuses to write', async () => {
      await expect(sinkFor(w.ana).write([])).rejects.toThrow('not_ready');
    });
  });
});
