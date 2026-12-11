// The same importer, writing into a team or the company. Only a curator of that place may do it, and the page policy allows Mine writes only,
// so every write goes through nyx.import_shared_write (migration 031), which checks the curator and writes the page and its History version.
// State (hash and version after our write) is kept per person in nyx.runs, as for Mine. A page with this source that someone else imported (or that
// this person has no stamp for) is left alone, counted as edited. Everything else is PgSink's: the chunks, the stamps, the outcomes.
import type pg from 'pg';
import { withUser } from '../db.ts';
import { UserError } from '../tools.ts';
import { unionAliases, type ExistingNote, type WriteOp } from './plan.ts';
import { PgSink, SOURCE_KIND } from './pgsink.ts';

export interface SharedPlace { place: 'team' | 'company'; teamId: string | null }

export class SharedSink extends PgSink {
  private where: SharedPlace;
  constructor(pool: pg.Pool, userId: string, where: SharedPlace, opts: { importId?: string; ledgerId?: string } = {}) {
    super(pool, userId, { wiki: 'shared', importId: opts.importId, ledgerId: opts.ledgerId });
    this.where = where;
    this.wiki = where.place === 'company' ? 'upload-company' : `upload-team-${where.teamId}`;
  }

  override async existing(): Promise<ExistingNote[]> {
    const { pages, runs } = await withUser(this.pool, this.userId, async (c) => ({
      pages: (await c.query(
        `select id, source_id, status, version from nyx.pages
          where place = $1 and team_id is not distinct from $2 and source_kind = $3 and left(source_id, $4) = $5`,
        [this.where.place, this.where.teamId, SOURCE_KIND, this.prefix.length, this.prefix])).rows,
      runs: (await c.query(`select result from nyx.runs where user_id = $1 and run_id like 'wiki-import:%' order by at, run_id`, [this.userId])).rows,
    }));
    this.state.clear();
    for (const r of runs) for (const [k, v] of Object.entries((r.result?.state ?? {}) as Record<string, { hash: string; version_at_import: number; wiki?: string }>)) this.state.set(k, v);
    this.loaded = true;
    const revivable = await this.revivableOf(pages.filter((p: { status: string }) => p.status === 'archived').map((p: { id: string }) => p.id));
    return pages.map((p: { id: string; source_id: string; status: string; version: number }) => {
      const st = this.state.get(p.source_id);
      if (revivable.has(p.id) && st && st.wiki === this.wiki) return { key: p.source_id.slice(this.prefix.length), hash: st.hash, archived: true, editedInNyx: false, foreign: false, pageId: p.id, revivable: true };
      return { key: p.source_id.slice(this.prefix.length), hash: st?.hash ?? '', archived: p.status === 'archived',
        editedInNyx: st ? p.version !== st.version_at_import : true, foreign: st !== undefined && st.wiki !== this.wiki, pageId: p.id };
    });
  }

  private call(c: pg.PoolClient, kind: 'create' | 'update' | 'revive', n: WriteOp['note'], aliases: string[], expect: number | null, archive = n.superseded) {
    return c.query(
      'select * from nyx.import_shared_write($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)',
      [kind, this.where.place, this.where.teamId, this.prefix + n.key, n.title, n.oneLine, aliases, n.body, n.section ?? null, n.source, n.sourceDate ?? n.updated.slice(0, 10),
        n.created, n.updated, n.checkedDate, n.reviewBy, expect, archive]);
  }

  protected override async create(c: pg.PoolClient, n: WriteOp['note']): Promise<number | null> {
    const r = (await this.call(c, 'create', n, n.aliases, null)).rows[0];
    if (r) this.touched = { id: r.id as string, kind: 'created', from: null };
    return r ? (r.version as number) : null;
  }

  protected override async update(c: pg.PoolClient, n: WriteOp['note']): Promise<number | null> {
    const sid = this.prefix + n.key;
    const st = this.state.get(sid);
    if (!st || st.wiki !== this.wiki) return null;
    if (n.revive) {
      const row = (await c.query(
        `select id, version, status, aliases from nyx.pages where place = $1 and team_id is not distinct from $2 and source_kind = $3 and source_id = $4`,
        [this.where.place, this.where.teamId, SOURCE_KIND, sid])).rows[0];
      if (!row || row.status !== 'archived') return null;
      const r = (await this.call(c, 'revive', n, unionAliases(row.aliases, n.aliases), row.version, false)).rows[0];
      if (!r) return null;
      this.touched = { id: row.id as string, kind: 'revived', from: row.version as number };
      return r.version as number;
    }
    const row = (await c.query(
      `select id, version, status, aliases from nyx.pages
        where place = $1 and team_id is not distinct from $2 and source_kind = $3 and source_id = $4`, // no lock here: the page policy lets only the owner lock; the function locks and re-checks the version
      [this.where.place, this.where.teamId, SOURCE_KIND, sid])).rows[0];
    if (!row || row.status !== 'current' || row.version !== st.version_at_import) return null;
    const r = (await this.call(c, 'update', n, unionAliases(row.aliases, n.aliases), row.version)).rows[0];
    if (!r) throw new UserError('the page moved');
    this.touched = { id: row.id as string, kind: 'changed', from: row.version as number };
    return r.version as number;
  }
}
