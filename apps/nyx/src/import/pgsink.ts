// The Postgres write path for the wiki importer. Everything runs as the person (withUser: the nyx_app role with
// nyx.user_id set), so Postgres itself keeps this to the person's own 'mine' pages. Nothing here reads or writes another
// person's, a team's or the company's pages, and nothing uses the admin login.
//
// Provenance: source_kind 'wiki', source_id = '<wiki>/<path>' (the wiki name is the one given with --wiki, so the same paths
// in a second wiki never collide; renaming a wiki makes a new set of pages), source label 'wiki: <path>'. The page's
// checked_date is the note's updated day and review_by is that + 180 days (both insert only).
// State: for each page we made, {hash, version_at_import, wiki} lives in nyx.runs.result, one run row per chunk of writes,
// written in the SAME transaction as the pages of that chunk. A crash loses at most the open chunk, pages and state
// together; a re-run changes nothing for what was committed. "Untouched since import" = the page's version still equals
// version_at_import (read back AFTER our own write, so our own write - or an alias the server adds in it - is not an edit).
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withUser } from '../db.ts';
import { noting } from '../version-note.ts';
import { UserError, insertMine, nyxRemember, updateMine } from '../tools.ts';
import { ImportError } from './common.ts';
import { unionAliases, type ExistingNote, type Outcome, type Sink, type WriteOp } from './plan.ts';

export const SOURCE_KIND = 'wiki';
export const RUN_PREFIX = 'wiki-import:';
type Stamp = { hash: string; version_at_import: number; wiki?: string };

/** A handle -> user id. Unknown and disabled users are refused with the same code; so is any login but nyx_app. */
export async function resolveUser(pool: pg.Pool, handle: string): Promise<string> {
  const role = (await pool.query('select current_user as u')).rows[0].u as string;
  if (role !== 'nyx_app') throw new ImportError('wrong_role');
  const id = (await pool.query('select nyx.resolve_handle($1) as id', [handle])).rows[0].id as string | null;
  if (!id) throw new ImportError('user_refused');
  const me = (await withUser(pool, id, (c) => c.query('select nyx.me() as me'))).rows[0].me as string | null;
  if (!me) throw new ImportError('user_refused'); // disabled
  return id;
}

export class PgSink implements Sink {
  protected state = new Map<string, Stamp>();
  protected loaded = false;
  protected chunkNo = 0;
  protected importId: string;
  /** The import run these writes belong to (its ledger: what undo needs), when there is one. */
  protected ledgerId: string | null;
  /** The page the last create or update wrote, for the ledger. */
  protected touched: { id: string; kind: 'created' | 'changed' | 'revived'; from: number | null } | null = null;

  protected pool: pg.Pool;
  protected userId: string;
  protected ownsPool: boolean;
  protected wiki: string;

  constructor(pool: pg.Pool, userId: string, opts: { wiki: string; importId?: string; ownsPool?: boolean; ledgerId?: string }) {
    this.ledgerId = opts.ledgerId ?? null;
    if (!/^[a-z0-9-]{1,40}$/.test(opts.wiki)) throw new ImportError('usage');
    this.wiki = opts.wiki;
    this.pool = pool;
    this.userId = userId;
    this.ownsPool = opts.ownsPool ?? false;
    this.importId = opts.importId ?? randomUUID();
  }

  async existing(): Promise<ExistingNote[]> {
    const { pages, runs } = await withUser(this.pool, this.userId, async (c) => ({
      pages: (await c.query(
        `select id, source_id, status, version from nyx.pages
          where owner_user = $1 and place = 'mine' and source_kind = $2 and left(source_id, $3) = $4`, [this.userId, SOURCE_KIND, this.prefix.length, this.prefix])).rows,
      runs: (await c.query(
        `select result from nyx.runs where user_id = $1 and run_id like $2 order by at, run_id`, [this.userId, `${RUN_PREFIX}%`])).rows,
    }));
    this.state.clear();
    for (const r of runs) for (const [k, v] of Object.entries((r.result?.state ?? {}) as Record<string, Stamp>)) this.state.set(k, v); // newest wins
    this.loaded = true;
    const revivable = await this.revivableOf(pages.filter((p: { status: string }) => p.status === 'archived').map((p: { id: string }) => p.id));
    return pages.map((p: { id: string; source_id: string; status: string; version: number }) => {
      const st = this.state.get(p.source_id);
      const key = p.source_id.slice(this.prefix.length);
      if (revivable.has(p.id) && st && st.wiki === this.wiki) return { key, hash: st.hash, archived: true, editedInNyx: false, foreign: false, pageId: p.id, revivable: true };
      // A page with this source that we have no stamp for is not ours to touch: treat it as edited.
      // A page stamped by another wiki name is refused outright.
      return { key, hash: st?.hash ?? '', archived: p.status === 'archived', editedInNyx: st ? p.version !== st.version_at_import : true, foreign: st !== undefined && st.wiki !== this.wiki, pageId: p.id };
    });
  }

  /** Of these pages, the ones this person's undo put away and nobody has touched since (migration 033). */
  protected async revivableOf(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await withUser(this.pool, this.userId, async (c) => (await c.query('select nyx.import_revivable($1::uuid[]) as id', [ids])).rows);
    return new Set(rows.map((r: { id: string }) => r.id));
  }

  protected get prefix(): string { return `${this.wiki}/`; }

  async write(ops: WriteOp[]): Promise<Outcome[]> {
    if (!this.loaded) throw new ImportError('not_ready');
    const runId = `${RUN_PREFIX}${this.importId}:${this.chunkNo++}`;
    const outcomes: Outcome[] = [];
    const stamped: Record<string, Stamp> = {};
    await withUser(this.pool, this.userId, async (c) => {
      for (const { kind, note } of ops) {
        await c.query('savepoint w');
        try {
          this.touched = null;
          const version = kind === 'create' ? await this.create(c, note) : await this.update(c, note);
          if (version === null) { await c.query('rollback to savepoint w'); outcomes.push('stale'); continue; }
          if (this.ledgerId && this.touched) {
            const t = this.touched as { id: string; kind: 'created' | 'changed' | 'revived'; from: number | null };
            await c.query('select nyx.import_ledger_add($1, $2, $3, $4, $5)', [this.ledgerId, t.id, t.kind, t.from, version]);
          }
          await c.query('release savepoint w');
          stamped[this.prefix + note.key] = { hash: note.hash, version_at_import: version, wiki: this.wiki };
          outcomes.push('written');
        } catch (e) {
          await c.query('rollback to savepoint w');
          outcomes.push(e instanceof UserError ? 'stale' : 'failed');
        }
      }
      if (Object.keys(stamped).length > 0) {
        await c.query('insert into nyx.runs (user_id, run_id, result) values ($1, $2, $3)',
          [this.userId, runId, JSON.stringify({ kind: 'wiki-import', state: stamped })]);
      }
    });
    for (const [k, v] of Object.entries(stamped)) this.state.set(k, v); // only after the commit (keys are full source ids)
    return outcomes;
  }

  /** Archive through the core's own path (nyx_remember delete), never raw SQL; then the version after it. */
  protected async archive(c: pg.PoolClient, id: string): Promise<number> {
    await nyxRemember(c, this.userId, { action: 'delete', id });
    return (await c.query('select version from nyx.pages where id = $1', [id])).rows[0].version as number;
  }

  /** The version of the new page (after the archive, for a superseded note), or null when a page with this source already exists. */
  protected async create(c: pg.PoolClient, n: WriteOp['note']): Promise<number | null> {
    const r = await insertMine(c, this.userId, {
      title: n.title, one_line: n.oneLine ?? '', aliases: n.aliases, body: n.body, review_by: n.reviewBy,
      source_kind: SOURCE_KIND, source_id: this.prefix + n.key, link: null, quote: null, source: n.source, source_date: n.sourceDate,
      created_at: n.created, updated_at: n.updated, checked_date: n.checkedDate, section: n.section,
    });
    if (r.existing) return null;
    this.touched = { id: r.id, kind: 'created', from: null };
    return n.superseded ? this.archive(c, r.id) : r.version;
  }

  /** The page version AFTER our own update (and archive), or null when the page moved, is archived, or is not ours. */
  protected async update(c: pg.PoolClient, n: WriteOp['note']): Promise<number | null> {
    if (n.revive) return this.revive(c, n);
    const sid = this.prefix + n.key;
    const st = this.state.get(sid);
    if (!st || st.wiki !== this.wiki) return null;
    const row = (await c.query(
      `select id, version, status, aliases from nyx.pages
        where owner_user = $1 and place = 'mine' and source_kind = $2 and source_id = $3 for update`, [this.userId, SOURCE_KIND, sid])).rows[0];
    if (!row || row.status !== 'current' || row.version !== st.version_at_import) return null;
    // The same update as nyx_remember update, with the version check. Aliases are the union: ours never remove the page's own.
    // checked_date becomes the note's updated day (the page's own value stays when we do not know it), never today.
    // review_by follows stale_after, which is in the file and changed (the hash says so) while the person has not edited the page;
    // without a stale_after it is not touched. A description replaces the one line only when there is one.
    // History says this version is an import (kind import, via import), like the page's first one.
    const done = await noting(c, { kind: 'import', via: 'import' }, () => updateMine(c, this.userId, row.id,
      { title: n.title, one_line: n.oneLine, aliases: unionAliases(row.aliases, n.aliases), body: n.body, review_by: n.staleAfter }, row.version, { checked_date: n.checkedDate }));
    if (!done) throw new UserError('the page moved');
    this.touched = { id: row.id, kind: 'changed', from: row.version };
    return n.superseded ? this.archive(c, row.id) : (await c.query('select version from nyx.pages where id = $1', [row.id])).rows[0].version as number;
  }

  /** A page an undo put away comes back: unarchived with the new text, as a new version of kind import. Only while it is still the undo's (version unchanged). */
  protected async revive(c: pg.PoolClient, n: WriteOp['note']): Promise<number | null> {
    const sid = this.prefix + n.key;
    const st = this.state.get(sid);
    if (!st || st.wiki !== this.wiki) return null;
    const row = (await c.query(
      `select id, version, status, aliases from nyx.pages where owner_user = $1 and place = 'mine' and source_kind = $2 and source_id = $3 for update`, [this.userId, SOURCE_KIND, sid])).rows[0];
    if (!row || row.status !== 'archived') return null;
    if (!(await c.query('select nyx.import_revivable($1::uuid[]) as id', [[row.id]])).rows[0]?.id) return null;
    const r = await noting(c, { kind: 'import', via: 'import' }, () => c.query(
      `update nyx.pages set status = 'current', deleted_at = null, title = $2, one_line = coalesce($3, one_line), aliases = $4, body = $5,
              review_by = coalesce($6::date, review_by), checked_date = coalesce($7::date, checked_date)
        where id = $1 and status = 'archived' and version = $8 returning version`,
      [row.id, n.title, n.oneLine, unionAliases(row.aliases, n.aliases), n.body, n.staleAfter, n.checkedDate, row.version]));
    if (!r.rows[0]) throw new UserError('the page moved');
    this.touched = { id: row.id, kind: 'revived', from: row.version };
    return r.rows[0].version as number;
  }

  async close(): Promise<void> { if (this.ownsPool) await this.pool.end(); }
}
