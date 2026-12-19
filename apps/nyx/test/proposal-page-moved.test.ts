import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, PAST, PAST2, type TestDb, type World } from './helpers.ts';
import { withUser } from '../src/db.ts';
import { loadCtx } from '../src/shape.ts';
import { createProposal } from '../src/proposals-api.ts';
import { Conflict } from '../src/pages-api.ts';
import { ApiError } from '../src/http.ts';
import { runTool, nyxPropose } from '../src/tools.ts';
import { startApi, Client, type Api } from './api-helpers.ts';

// A suggestion is written against the version read at the start; the insert policy wants that version still to be the page's. When the
// page moves in between (a bring back commits on another connection), the answer is "the page changed", never "not found".
let db: TestDb; let w: World; let api: Api; let benClient: Client;
beforeAll(async () => { db = await createTestDb({ fakeNow: false }); w = await seedWorld(db); api = await startApi(db); benClient = await new Client(api).signIn('ben'); });
afterAll(async () => { await api.close(); await db.drop(); });

const EARLY_READ = 'from nyx.pages where id = $1 and status = \'current\'';
/** The reviewer is picked just before the insert: the last query before it. */
const PICKED = 'nyx.can_decide_user';
const MCP_READ = 'select place, team_id, version from nyx.pages where id = $1';

/** Wrap c.query: once a query containing `needle` has returned, run `after` (to completion) before the caller sees the result. */
function afterFirst(c: pg.PoolClient, needle: string, after: () => Promise<void>) {
  const q = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
  let fired = false;
  (c as unknown as { query: unknown }).query = async (...a: unknown[]) => {
    const r = await q(...a);
    if (!fired && typeof a[0] === 'string' && a[0].includes(needle)) { fired = true; await after(); }
    return r;
  };
}
/** The bring back of version 1, committed on its own connection as the person. */
async function bringBackCommitted(userId: string, id: string, base: number) {
  const c = await db.app.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('nyx.user_id', $1, true)", [userId]);
    await c.query('select nyx.bring_back_version($1, 1, $2, current_date)', [id, base]);
    await c.query('commit');
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
}
/** A team page at version 2 (made the way the app makes one: an approved suggestion), owned by someone else than the proposer. */
async function twoVersions(): Promise<string> {
  const id = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: `Moved ${Math.random().toString(36).slice(2, 8)}`, one_line: 'o', body: 'One.\n' });
  await withUser(db.app, w.ana, async (c) => {
    await createProposal(await loadCtx(c, w.ana), { page_id: id, base_version: 1, changes: { body: 'One.\nTwo.\n' }, reason: 'r', source: SRC, approve_now: true });
  });
  expect(await version(id)).toBe(2);
  return id;
}
const proposalsOn = async (id: string) => (await db.admin.query("select count(*)::int as n from nyx.proposals where page_id = $1 and state = 'open'", [id])).rows[0].n;
const version = async (id: string) => (await db.admin.query('select version from nyx.pages where id = $1', [id])).rows[0].version;
const SRC = { text: 'Handbook', date: PAST2 };

describe('the page moves between the early read and the insert', () => {
  it('REST: createProposal answers a version conflict, saves nothing, and the page stays at the bring back', async () => {
    const id = await twoVersions();
    const err = await withUser(db.app, w.ben, async (c) => {
      const ctx = await loadCtx(c, w.ben);
      afterFirst(c, EARLY_READ, () => bringBackCommitted(w.ana, id, 2));
      return createProposal(ctx, { page_id: id, base_version: 2, changes: { body: 'y\n' }, reason: 'r', source: SRC }).then(() => null, (e: unknown) => e);
    });
    expect(err).toBeInstanceOf(Conflict);
    expect((err as Conflict).pageId).toBe(id);
    expect(await version(id)).toBe(3);
    expect(await proposalsOn(id)).toBe(0);
  });
  it('MCP nyx_propose: says the page changed, saves nothing', async () => {
    const id = await twoVersions();
    const pool = { connect: async () => { const c = await db.app.connect(); afterFirst(c, MCP_READ, () => bringBackCommitted(w.ana, id, 2)); return c; } } as unknown as pg.Pool;
    const r = await runTool(pool, w.ben, (c) => nyxPropose(c, w.ben, { place: 'team', page_id: id, changes: { body: 'y' }, reason: 'r', source: 's', source_date: PAST }));
    expect(r).toEqual({ text: 'The page changed while you were proposing. Open it again and propose against the new version.', isError: true });
    expect(await version(id)).toBe(3);
    expect(await proposalsOn(id)).toBe(0);
  });
});

describe('a real refusal at insert time is still not found', () => {
  it('REST: the page leaves the caller\'s reach (moved to Mine) after the early read: 404, not a conflict', async () => {
    const id = await twoVersions();
    const err = await withUser(db.app, w.ben, async (c) => {
      const ctx = await loadCtx(c, w.ben);
      afterFirst(c, EARLY_READ, async () => { await db.admin.query('update nyx.pages set place = $2, team_id = null where id = $1', [id, 'mine']); });
      return createProposal(ctx, { page_id: id, base_version: 2, changes: { body: 'y\n' }, reason: 'r', source: SRC }).then(() => null, (e: unknown) => e);
    });
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
    expect(await proposalsOn(id)).toBe(0);
  });
  it('MCP: the page moved to Mine after the early read says Not allowed, not that the page changed', async () => {
    const id = await twoVersions();
    const pool = { connect: async () => { const c = await db.app.connect(); afterFirst(c, MCP_READ, async () => { await db.admin.query('update nyx.pages set place = $2, team_id = null where id = $1', [id, 'mine']); }); return c; } } as unknown as pg.Pool;
    const r = await runTool(pool, w.ben, (c) => nyxPropose(c, w.ben, { place: 'team', page_id: id, changes: { body: 'y' }, reason: 'r', source: 's', source_date: PAST }));
    expect(r).toEqual({ text: 'Not allowed.', isError: true });
    expect(await proposalsOn(id)).toBe(0);
  });
});

describe('a page that is no longer current, or a caller who left the team, between the read and the insert', () => {
  const archive = (id: string) => async () => { await db.admin.query("update nyx.pages set status = 'archived', version = version + 1 where id = $1", [id]); };
  /** The caller is taken out of the team (so the insert policy's membership clause fails) and put back by the returned function. */
  async function removeBen() {
    const row = (await db.admin.query('select curator from nyx.team_members where team_id = $1 and user_id = $2', [w.atlas, w.ben])).rows[0];
    await db.admin.query('delete from nyx.team_members where team_id = $1 and user_id = $2', [w.atlas, w.ben]);
    return () => db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,$3)', [w.atlas, w.ben, row.curator]);
  }
  const mcpPool = (hook: (c: pg.PoolClient) => void) => ({ connect: async () => { const c = await db.app.connect(); hook(c); return c; } }) as unknown as pg.Pool;
  const propose = (pool: pg.Pool, id: string) => runTool(pool, w.ben, (c) => nyxPropose(c, w.ben, { place: 'team', page_id: id, changes: { body: 'y' }, reason: 'r', source: 's', source_date: PAST }));

  it('REST: archived (version bumped) after the early read: 404, not a conflict', async () => {
    const id = await twoVersions();
    const err = await withUser(db.app, w.ben, async (c) => {
      const ctx = await loadCtx(c, w.ben);
      afterFirst(c, EARLY_READ, archive(id));
      return createProposal(ctx, { page_id: id, base_version: 2, changes: { body: 'y\n' }, reason: 'r', source: SRC }).then(() => null, (e: unknown) => e);
    });
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
    expect(await proposalsOn(id)).toBe(0);
  });
  it('MCP: archived (version bumped) after the early read: Not allowed, not that the page changed', async () => {
    const id = await twoVersions();
    const r = await propose(mcpPool((c) => afterFirst(c, MCP_READ, archive(id))), id);
    expect(r).toEqual({ text: 'Not allowed.', isError: true });
    expect(await proposalsOn(id)).toBe(0);
  });
  it('REST: the caller is removed from the team after the early read: 404', async () => {
    const id = await twoVersions();
    const undo: { f?: () => Promise<unknown> } = {};
    try {
      const err = await withUser(db.app, w.ben, async (c) => {
        const ctx = await loadCtx(c, w.ben);
        afterFirst(c, PICKED, async () => { undo.f = await removeBen(); });
        return createProposal(ctx, { page_id: id, base_version: 2, changes: { body: 'y\n' }, reason: 'r', source: SRC }).then(() => null, (e: unknown) => e);
      });
      expect((err as ApiError).status).toBe(404);
    } finally { await undo.f?.(); }
    expect(await proposalsOn(id)).toBe(0);
  });
  it('MCP: the caller is removed from the team after the early read: Not allowed', async () => {
    const id = await twoVersions();
    const undo: { f?: () => Promise<unknown> } = {};
    try {
      const r = await propose(mcpPool((c) => afterFirst(c, PICKED, async () => { undo.f = await removeBen(); })), id);
      expect(r).toEqual({ text: 'Not allowed.', isError: true });
    } finally { await undo.f?.(); }
    expect(await proposalsOn(id)).toBe(0);
  });
});

describe('through the real route', () => {
  const KEY = 7_354_001;
  it('a bring back that commits between the early read and the insert answers 409 with the conflict body', async () => {
    const id = await twoVersions();
    // In this test database only, the reviewer check (run after the early read, before the insert) waits on an advisory lock first.
    // The insert's policy reads a fresh snapshot per statement, so the wait has to sit in an earlier statement than the insert.
    await db.admin.query('alter function nyx.can_decide_user(uuid, text, uuid, uuid) rename to can_decide_user_orig');
    await db.admin.query(`create function nyx.can_decide_user(p_user uuid, p_place text, p_team uuid, p_page uuid) returns boolean
      language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
      begin perform pg_advisory_lock(${KEY}); perform pg_advisory_unlock(${KEY}); return nyx.can_decide_user_orig(p_user, p_place, p_team, p_page); end $$`);
    const holder = await db.app.connect();
    try {
      await holder.query('select pg_advisory_lock($1)', [KEY]);
      const res = benClient.post('/api/proposals', { page_id: id, base_version: 2, changes: { body: 'y\n' }, reason: 'r', source: SRC });
      // no timer: ask the database until the insert is parked on the lock
      let parked = false;
      for (let i = 0; i < 20_000 && !parked; i++) {
        parked = (await db.admin.query("select 1 from pg_locks where locktype = 'advisory' and not granted and objid = $1", [KEY])).rowCount === 1;
      }
      expect(parked).toBe(true);
      await bringBackCommitted(w.ana, id, 2);
      await holder.query('select pg_advisory_unlock($1)', [KEY]);
      const r = await res;
      expect(r.status, JSON.stringify(r.json)).toBe(409);
      expect(r.json.error).toMatchObject({ code: 'version_conflict', current_version: 3 });
    } finally {
      await holder.query('select pg_advisory_unlock_all()').catch(() => {}); holder.release();
      await db.admin.query('drop function nyx.can_decide_user(uuid, text, uuid, uuid)');
      await db.admin.query('alter function nyx.can_decide_user_orig(uuid, text, uuid, uuid) rename to can_decide_user');
    }
    expect(await version(id)).toBe(3);
    expect(await proposalsOn(id)).toBe(0);
  });
});
