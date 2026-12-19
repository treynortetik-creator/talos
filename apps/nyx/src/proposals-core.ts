import type pg from 'pg';

/** The proposal rules the MCP tool and the REST routes share: who is asked, the insert, the audit row. Nothing else decides these. */
export interface NewProposal {
  pageId: string | null; place: 'team' | 'company'; teamId: string | null; base: number | null;
  title: string | null; one_line: string | null; aliases: string[] | null; body: string | null; section: string | null;
  reason: string; source: string; sourceDate: string;
  sourceLink?: string | null; clearLink?: boolean; reviewBy?: string | null;
  reviewerId?: string | null; replacesId?: string | null;
  /** The older version this suggestion brings back (a change to a page only). */
  broughtBackFrom?: number | null;
}

/** A person named as the reviewer cannot decide here. */
export class ReviewerNotAllowed extends Error { constructor() { super('That person cannot decide here.'); } }
/** No reviewer was named and nobody can be picked. */
export class ReviewerRequired extends Error { constructor() { super('Nobody can review this yet: name a reviewer.'); } }

/** The page was changed by someone else between the caller reading it and the insert (the insert policy wants the version the suggestion was written against). */
export class PageMoved extends Error {
  pageId: string;
  constructor(pageId: string) { super('The page changed while this was being sent.'); this.pageId = pageId; }
}

const canDecide = async (c: pg.PoolClient, user: string, p: Pick<NewProposal, 'place' | 'teamId' | 'pageId'>) =>
  (await c.query('select nyx.can_decide_user($1, $2, $3, $4) as ok', [user, p.place, p.teamId, p.pageId])).rows[0].ok as boolean;

/**
 * The person asked. Named: must be able to decide here. Not named: for a change, the page owner (the proposer when the proposer is
 * the owner); otherwise a curator of the place other than the proposer, else the proposer when a curator, else nobody (an error).
 */
export async function pickReviewer(c: pg.PoolClient, me: string, p: NewProposal): Promise<string> {
  if (p.reviewerId) {
    if (!(await canDecide(c, p.reviewerId, p))) throw new ReviewerNotAllowed();
    return p.reviewerId;
  }
  if (p.pageId) {
    const owner = (await c.query('select owner_user from nyx.pages where id = $1', [p.pageId])).rows[0]?.owner_user as string | null | undefined;
    if (owner && (await canDecide(c, owner, p))) return owner;
  }
  const curators = (await c.query('select cid as id from nyx.place_curators($1, $2) cid order by cid', [p.place, p.teamId])).rows.map((r) => r.id as string);
  const other = curators.find((x) => x !== me);
  if (other) return other;
  if (curators.includes(me)) return me;
  throw new ReviewerRequired();
}

/** Insert the proposal as the caller (the insert policy applies) and write the audit row. Returns the new id. */
export async function insertProposal(c: pg.PoolClient, me: string, p: NewProposal): Promise<string> {
  const reviewer = await pickReviewer(c, me, p);
  const r = await c.query(
    `insert into nyx.proposals (page_id, place, team_id, base_version, title, one_line, aliases, body, section, reason, source, source_date,
                                source_link, clear_link, review_by, proposer, reviewer_id, replaces_id, brought_back_from)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) returning id`,
    [p.pageId, p.place, p.teamId, p.base, p.title, p.one_line, p.aliases, p.body, p.section, p.reason, p.source, p.sourceDate, p.sourceLink ?? null, p.clearLink ?? false, p.reviewBy ?? null, me, reviewer, p.replacesId ?? null, p.broughtBackFrom ?? null]);
  const id = r.rows[0].id as string;
  await auditPropose(c, me, p, id);
  return id;
}

export async function auditPropose(c: pg.PoolClient, me: string, p: { pageId: string | null; place: string }, id: string) {
  await c.query('insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail) values ($1,$2,$3,$4,$5,$6)',
    [me, 'propose', p.place, p.pageId, id, JSON.stringify({ page_ids: p.pageId ? [p.pageId] : [] })]);
}

/**
 * insertProposal inside a savepoint. When the insert policy refuses (42501) a change to a page the caller can still read, still current, at another
 * version than the one it was written against, the page moved after the early read: PageMoved, not a refusal. Any other refusal
 * (the page is gone or hidden) is rethrown as it came.
 */
export async function insertProposalChecked(c: pg.PoolClient, me: string, p: NewProposal): Promise<string> {
  await c.query('savepoint ins_prop');
  try {
    const id = await insertProposal(c, me, p);
    await c.query('release savepoint ins_prop');
    return id;
  } catch (e) {
    await c.query('rollback to savepoint ins_prop');
    if ((e as { code?: string }).code === '42501' && p.pageId && p.base !== null) {
      const now = (await c.query('select version from nyx.pages where id = $1 and status = \'current\' and page_type = \'page\'', [p.pageId])).rows[0];
      if (now && now.version !== p.base) throw new PageMoved(p.pageId);
    }
    throw e;
  }
}
