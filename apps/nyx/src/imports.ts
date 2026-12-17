// Importing a folder or a zip through the web and through Claude: upload -> preview (the importer's dry run, during the upload) -> commit.
// Everything about one import belongs to the person who started it; nobody else can see it (not found). The files are staged on disk under
// NYX_IMPORT_DIR, one folder per import, and removed when the import ends or after 24 hours. Nothing a page says, and no file name, goes to a log,
// the audit or an error: answers are codes and counts; paths and titles appear only in the list the importing person asks for.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, promises as fsp } from 'node:fs';
import type http from 'node:http';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type pg from 'pg';
import type { Clock } from './clock.ts';
import { withUser } from './db.ts';
import { ApiError, COMPANY_TEAM, UUID_RE, notFound } from './http.ts';
import { ImportError, NOTE_EXT } from './import/common.ts';
import { blankOffThread } from './import/plan.ts';
import { detectSecrets } from './import/secrets.ts';
import { NAME_KIND, NOT_RELEASABLE, PATH_KIND, STILL_SECRET, UNREADABLE_KIND } from './import/blank.ts';
import { applyPlan, buildPlanOffThread, type ExistingNote, type Outcome, type Plan, type Sink, type WriteOp } from './import/plan.ts';
import { PgSink } from './import/pgsink.ts';
import { SharedSink } from './import/sharedsink.ts';
import { LIMITS, receive, type SkipReason, type Staged, type UploadLimits } from './import/stage.ts';
import { isoZ } from './time.ts';

export const SOURCE_WIKI = 'upload';
export const IMPORT_TTL_HOURS = 24;
export const TOKEN_MINUTES = 15;
export const LIST_MAX = 20;
export const UNDO_HOURS = 24;
const UNDO_BATCH = 200;
const UNDO_BATCH_TIMEOUT_MS = 60_000; // a batch is short; this is only the fallback for pages with very large text
const UNDO_TRIES = 4;
const RUN_STATES = ['previewed', 'committing', 'done', 'failed', 'expired', 'cancelled'];
/** One person may have this many imports at once (uploading, waiting for a decision, committing). Staged files take disk. */
export const MAX_LIVE_PER_PERSON = 5;
/** Uploads being received or planned at once in this server; more is 503 for a minute. */
export const MAX_ACTIVE_UPLOADS = 6;
export const MAX_STAGED_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_PERSON_BYTES = 400 * 1024 * 1024;
const STALE_COMMIT_SECONDS = 120;

export type PlaceSpec = { place: 'mine'; teamId: null } | { place: 'team'; teamId: string } | { place: 'company'; teamId: null };
export type ItemAction = 'new' | 'changed' | 'same' | 'duplicate' | 'skipped' | 'refused';
export interface SecretSpot { line: number | null; kind: string }
/** `secret`: on a refused file, where its secrets are (line number and kind in words; never a value or the text of a line). */
export interface ItemRow { path: string; title: string | null; action: ItemAction; reason: string | null; section: string | null; page_id: string | null; secret?: SecretSpot[] }
export interface Summary {
  counts: { files: number; new: number; changed: number; same: number; duplicate: number; skipped: number; refused: number };
  reasons: { reason: string; count: number }[];
  sections: { name: string; count: number }[];
  links: { total: number; resolved: number; unresolved: number; ambiguous: number };
  archived_in_preview: number;
}
export interface ImportResult { created: number; updated: number; unchanged: number; skipped: number; refused: number; archived_left_alone: number; links_resolved: number; links_unresolved: number }
interface Row {
  id: string; user_id: string; place: 'mine' | 'team' | 'company'; team_id: string | null; state: string; created_at: Date; expires_at: Date;
  plan_at: string | null; summary: Summary | null; result: ImportResult | null; place_name: string;
  committed_at: Date | null; undone_at: Date | null; undo_started_at: Date | null; undo_progress: { processed?: number; total?: number } | null; undo_open: boolean;
}

export interface ImportsConfig {
  dir?: string;
  limits?: Partial<UploadLimits>;
  /** Uploads received and planned at once in this server (default 6). */
  maxActive?: number;
  /** Server-wide bytes of staged files allowed (default 2 GB); an upload that could pass it is told to wait (503). */
  maxStagedBytes?: number;
  /** One person's share of staged bytes (default 400 MB): an upload is refused (429) when it could pass it. */
  maxPersonBytes?: number;
  /** Time allowed for taking the secrets out of one refused note (default 4 s); tests shorten it. */
  blankBudgetMs?: number;
  blankTotalMs?: number; // one upload's whole blanking time (default 30 s); the notes after it are not blanked
  blankLimitMb?: number; // the blanking worker's memory limit, for tests
  /** A staged folder younger than this is never swept (its upload may be starting; default 10 minutes). */
  sweepGraceMs?: number;
  /** For tests only: the clock the database's nyx.now() follows in this service's own transactions (the undo window). Production leaves it out. */
  clock?: Clock;
  /** For tests only: runs after each committed chunk; returning 'die' stops the commit as a killed server would (state stays committing). */
  afterChunk?: (importId: string, chunk: number) => 'die' | void | Promise<'die' | void>;
  /** Pages an undo handles in one transaction (default 200). */
  undoBatch?: number;
  /** For tests only: runs before each attempt of an undo batch; returning 'die' stops the undo as a killed server would, throwing makes the attempt fail. */
  onUndoBatch?: (info: { importId: string; batch: number; attempt: number }) => 'die' | void;
}

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest();
const TOKEN_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;

export function parsePlace(raw: string | null | undefined): PlaceSpec {
  const v = (raw ?? 'mine').trim();
  if (v === '' || v === 'mine') return { place: 'mine', teamId: null };
  if (v === 'company') return { place: 'company', teamId: null };
  const m = /^team:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(v);
  if (m && m[1].toLowerCase() !== COMPANY_TEAM) return { place: 'team', teamId: m[1].toLowerCase() };
  throw new ApiError(422, 'validation_failed', 'Some fields need fixing.', { fields: [{ field: 'place', code: 'bad_format', message: 'place must be mine, company or team:<id>.' }] });
}

/** The tidy word for a reason, for a person (Claude's answer). */
const REASON_WORDS: Record<string, string> = {
  hidden: 'hidden files and folders (a name starting with a dot, or tooling folders)', not_a_note: 'not a note (only .md, .markdown and .txt are imported)',
  too_big: 'too big', empty: 'empty', bad_path: 'a path that is not safe', not_text: 'not readable as text', unreadable: 'could not be read',
  archived: 'already imported, then archived or deleted (left alone)', edited_in_nyx: 'changed in Nyx since the import (left alone)', other_source: 'already imported under another name',
  secret: 'looks like it holds a password or key', same_path: 'the same path as another file in this upload', same_title: 'the same title as another note in this upload', secret_blanked: 'looked like a password or key; imported with the secret parts removed',
};
const pagesWord = (n: number) => `${n} ${n === 1 ? 'page' : 'pages'}`;
/** The answer of an undo in plain words, built from counts only. */
export function undoWords(u: { archived: number; restored: number; kept_edited: number }): string {
  const parts: string[] = [];
  if (u.archived) parts.push(`${pagesWord(u.archived)} the import added ${u.archived === 1 ? 'was' : 'were'} put away`);
  if (u.restored) parts.push(`${pagesWord(u.restored)} the import changed went back to the earlier text`);
  if (u.kept_edited) parts.push(`${pagesWord(u.kept_edited)} kept because ${u.kept_edited === 1 ? 'it was' : 'they were'} edited after the import`);
  return parts.length ? `${parts.join('; ')}.` : 'Nothing needed undoing.';
}
/**
 * NYX_IMPORT_BLANK_BUDGET_MS (dev and tests only): a small budget for taking secrets out of one note, so an end-to-end run can make a long note stay
 * refused ("still looks secret after blanking") the same way every time. It is honoured only when NYX_DEV=1 or NODE_ENV=test, and never when
 * NODE_ENV=production. It limits the work to 50 questions to the detector per ms of budget (the time limit stays as it is), so the result does not depend on
 * how fast the machine is: a note of a few lines is unaffected at 1, a note of a couple of hundred secret lines is always given up.
 */
export function devBlankBudget(env: Record<string, string | undefined> = process.env): { maxChecks: number } | undefined {
  if (env.NODE_ENV === 'production') return undefined;
  if (env.NYX_DEV !== '1' && env.NODE_ENV !== 'test') return undefined;
  const v = env.NYX_IMPORT_BLANK_BUDGET_MS;
  if (v === undefined || !/^\d{1,6}$/.test(v)) return undefined;
  return { maxChecks: +v * 50 };
}
export const reasonWord = (r: string): string => REASON_WORDS[r] ?? r;

/** Why a path asked for in a release is not taken in: not a held-back file of this run, or one of the three kinds that have no blanked copy. */
export type ReleaseRefusal = 'not_held' | 'name_secret' | 'still_secret' | 'unreadable';
/**
 * Why a refused file cannot come in blanked, or null when it can. The same reading as the web's (a secret in the path first, then "still looks secret",
 * then could not be read, which is also a refused file with no kind at all): one place decides it for the release, its answer and the status marks.
 */
export function heldWhy(i: Pick<ItemRow, 'secret'>): Exclude<ReleaseRefusal, 'not_held'> | null {
  const kinds = (i.secret ?? []).map((x) => x.kind);
  if (kinds.includes(PATH_KIND)) return 'name_secret';
  if (kinds.includes(STILL_SECRET)) return 'still_secret';
  if (kinds.includes(UNREADABLE_KIND) || kinds.length === 0 || kinds.some((k) => NOT_RELEASABLE.includes(k))) return 'unreadable';
  return null;
}
/** A refused file only its name looked secret for: released, it comes in as it is, nothing blanked (the web's `blanks`, web/src/lib/import.ts). */
export const nameOnly = (i: Pick<ItemRow, 'secret'>): boolean => (i.secret ?? []).length > 0 && (i.secret ?? []).every((x) => x.kind === NAME_KIND);
/** At most this many of the caller's own paths are said back in a release answer (as the web's list); the rest are a count. */
export const RELEASE_ECHO_MAX = 200;
/** The refused paths of a release, as said back: the first RELEASE_ECHO_MAX, and how many more there were. */
export const echoRefused = (refused: { path: string; code: ReleaseRefusal }[]) => ({ refused: refused.slice(0, RELEASE_ECHO_MAX), more: Math.max(0, refused.length - RELEASE_ECHO_MAX) });

type Plan2 = Plan; // the importer's plan

/** A file's row for what the planner decided about it. */
function planRow(i: Plan['items'][number]): ItemRow {
  const base = { path: i.key, title: i.title, section: i.section ?? null, page_id: i.pageId ?? null };
  switch (i.action) {
    case 'create': return { ...base, page_id: null, action: 'new', reason: null };
    case 'update': return { ...base, action: 'changed', reason: null };
    case 'unchanged': return { ...base, action: 'same', reason: null };
    case 'left_archived': return { ...base, action: 'skipped', reason: 'archived' };
    case 'left_edited': return { ...base, action: 'skipped', reason: 'edited_in_nyx' };
    default: return { ...base, action: 'skipped', reason: 'other_source' };
  }
}

/**
 * Notes that share a title are all imported (as the CLI does); the later ones carry the reason `same_title` so the preview can say links may be
 * ambiguous. Notes that already have a page (same, changed) come first, then paths in order. A note imported with its secrets taken out keeps its own reason.
 */
function markSharedTitles(items: ItemRow[]): void {
  for (const r of items) if (r.action === 'new' && r.reason === 'same_title') r.reason = null;
  const byTitle = (title: string) => title.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
  const rows = items.filter((r) => r.title !== null && (r.action === 'new' || r.action === 'changed' || r.action === 'same')).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const claimed = new Set<string>();
  for (const r of [...rows.filter((x) => x.action !== 'new'), ...rows.filter((x) => x.action === 'new')]) {
    const t = byTitle(r.title!);
    if (claimed.has(t)) { if (r.action === 'new' && r.reason === null) r.reason = 'same_title'; } else claimed.add(t);
  }
}

/** The counts, reasons and sections of a set of rows. A file is in exactly one bucket, so files = new + changed + same + duplicate + skipped + refused. */
export function summarize(items: ItemRow[]): Omit<Summary, 'links'> {
  items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const n = (a: ItemAction) => items.filter((i) => i.action === a).length;
  const reasons = new Map<string, number>();
  for (const i of items) if (i.reason) reasons.set(i.reason, (reasons.get(i.reason) ?? 0) + 1);
  const sections = new Map<string, number>();
  for (const i of items) if (i.section && (i.action === 'new' || i.action === 'changed' || i.action === 'same')) sections.set(i.section, (sections.get(i.section) ?? 0) + 1);
  return {
    counts: { files: items.length, new: n('new'), changed: n('changed'), same: n('same'), duplicate: n('duplicate'), skipped: n('skipped'), refused: n('refused') },
    reasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1)),
    sections: [...sections].map(([name, count]) => ({ name, count })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    archived_in_preview: items.filter((i) => i.reason === 'archived').length,
  };
}

/**
 * What every file of the upload would do, and the numbers. `secrets`: for each refused file, where the importer found secrets (line and kind in
 * words, never a value).
 */
export function classify(plan: Plan2, staged: Staged, secrets: Map<string, SecretSpot[]> = new Map()): { items: ItemRow[]; summary: Omit<Summary, 'links'> } {
  const items: ItemRow[] = plan.items.map(planRow);
  const seen = new Set(plan.items.map((i) => i.key));
  const row = (path: string, title: string | null, action: ItemAction, reason: string | null, secret?: SecretSpot[]) =>
    items.push({ path, title, action, reason, section: null, page_id: null, ...(secret ? { secret } : {}) });
  for (const r of plan.rejects) { seen.add(r.key); row(r.key, null, r.why === 'secret' ? 'refused' : 'skipped', r.why, r.why === 'secret' ? secrets.get(r.key) ?? [] : undefined); }
  for (const s of staged.skipped) row(s.path, null, 'skipped', s.reason as SkipReason);
  for (const d of staged.duplicates) row(d, null, 'duplicate', 'same_path');
  // a staged note the importer did not account for (it never should): listed, never lost
  for (const n of staged.notes) if (!seen.has(n)) row(n, null, 'skipped', 'unreadable');
  markSharedTitles(items);
  return { items, summary: summarize(items) };
}

class Watching implements Sink {
  creates = 0; updates = 0; lost = 0; stale = 0; threw = false; chunk = 0;
  private inner: Sink; private beat: () => Promise<void>; private after: (n: number) => Promise<'die' | void>;
  died = false;
  constructor(inner: Sink, beat: () => Promise<void>, after: (n: number) => Promise<'die' | void>) { this.inner = inner; this.beat = beat; this.after = after; }
  existing(): Promise<ExistingNote[]> { return this.inner.existing(); }
  async write(ops: WriteOp[]): Promise<Outcome[]> {
    if (this.died) throw new Error('stopped');
    let out: Outcome[];
    try { out = await this.inner.write(ops); } catch (e) { this.threw = true; throw e; }
    out.forEach((o, i) => { if (o === 'written') { if (ops[i].kind === 'create') this.creates++; else this.updates++; } else { this.lost++; if (o === 'stale') this.stale++; } });
    await this.beat().catch(() => {});
    let verdict: 'die' | void;
    try { verdict = await this.after(this.chunk++); } catch (e) { this.threw = true; throw e; }
    if (verdict === 'die') { this.died = true; throw new Error('stopped'); }
    return out;
  }
}

export class ImportService {
  readonly pool: pg.Pool;
  readonly dir: string;
  readonly limits: UploadLimits;
  private cfg: ImportsConfig;
  private active = 0;
  /** Bytes staged per import, and in all: kept as imports start and end, started from one walk (not a walk per upload). */
  private bytesById = new Map<string, number>();
  private stagedTotal = 0;
  private usageReady: Promise<void> | null = null;
  private inflight = new Map<string, Promise<ReturnType<ImportService['runJson']>>>();

  constructor(pool: pg.Pool, cfg: ImportsConfig = {}) {
    this.pool = pool;
    this.cfg = cfg;
    // In the image (NODE_ENV=production): data/imports, made for the node user there. Anywhere else: outside the repo tree, so a local run can never
    // stage people's notes where git or an image build would pick them up; the folder is checked to be ours and private before every use.
    this.dir = cfg.dir ?? process.env.NYX_IMPORT_DIR ?? (process.env.NODE_ENV === 'production'
      ? fileURLToPath(new URL('../data/imports', import.meta.url))
      : join(tmpdir(), `nyx-imports-${process.getuid?.() ?? 'x'}`));
    this.limits = { ...LIMITS, ...cfg.limits };
  }

  /** withUser, with the database's nyx.now() moved to the service's test clock (a no-op in production, where nyx.now() is now()). */
  private withUserAt<T>(userId: string, fn: (c: pg.PoolClient) => Promise<T>, timeoutMs?: number): Promise<T> {
    const clock = this.cfg.clock;
    return withUser(this.pool, userId, async (c) => {
      if (clock) await c.query("select set_config('nyx.now', $1, true)", [new Date(clock.now()).toISOString()]);
      return fn(c);
    }, timeoutMs);
  }

  // ------------------------------------------------------------ places and rights
  /** Throws 403 not_yours unless the person may import into this place: Mine always; a team or the company only for a curator there. */
  async checkRights(userId: string, p: PlaceSpec): Promise<void> {
    if (p.place === 'mine') return;
    const gate = p.place === 'company' ? COMPANY_TEAM : p.teamId;
    const ok = await withUser(this.pool, userId, async (c) => !!(await c.query('select 1 from nyx.team_members where team_id = $1 and user_id = $2 and curator', [gate, userId])).rows[0]);
    if (!ok) throw new ApiError(403, 'not_yours', 'Only an owner or curator of that place can import into it.');
  }

  /** The places the person may import into: exactly the ones checkRights lets through (Mine; teams and the company where they are a curator). */
  async places(userId: string): Promise<{ places: { kind: 'mine' | 'team' | 'company'; id: string | null; name: string }[] }> {
    const rows = await withUser(this.pool, userId, async (c) => (await c.query(
      `select t.id, t.name, (select value from nyx.config where key = 'company_name') as company_name
         from nyx.team_members m join nyx.teams t on t.id = m.team_id where m.user_id = $1 and m.curator order by lower(t.name), t.id`, [userId])).rows);
    const places: { kind: 'mine' | 'team' | 'company'; id: string | null; name: string }[] = [{ kind: 'mine', id: null, name: 'Mine' }];
    const co = rows.find((r) => r.id === COMPANY_TEAM);
    if (co) places.push({ kind: 'company', id: COMPANY_TEAM, name: co.company_name ?? 'Company' });
    for (const r of rows) if (r.id !== COMPANY_TEAM) places.push({ kind: 'team', id: r.id, name: r.name });
    return { places };
  }

  // ------------------------------------------------------------ rows
  private async load(userId: string, id: string): Promise<Row | null> {
    if (!UUID_RE.test(id)) return null;
    return this.withUserAt(userId, async (c) => (await c.query(
      `select i.id, i.user_id, i.place, i.team_id, i.state, i.created_at, i.expires_at, i.plan_at::text as plan_at, i.summary, i.result,
              i.committed_at, i.undone_at, i.undo_started_at, i.undo_progress, (i.state = 'done' and i.undone_at is null and i.undo_started_at is null and i.committed_at is not null and nyx.now() < i.committed_at + interval '24 hours') as undo_open,
              case i.place when 'mine' then 'Mine' when 'company' then coalesce((select value from nyx.config where key = 'company_name'), 'Company')
                           else coalesce((select t.name from nyx.teams t where t.id = i.team_id), '') end as place_name
         from nyx.imports i where i.id = $1 and i.user_id = $2 and i.state <> 'uploading'`, [id, userId])).rows[0] ?? null);
  }

  private runJson(r: Row) {
    const s = r.summary;
    const expired = r.state === 'previewed' && r.expires_at.getTime() <= Date.now();
    return {
      id: r.id, state: expired ? 'expired' : r.state,
      place: { kind: r.place, id: r.place === 'mine' ? null : r.place === 'company' ? COMPANY_TEAM : r.team_id, name: r.place_name },
      created_at: isoZ(r.created_at), expires_at: isoZ(r.expires_at),
      counts: s?.counts ?? { files: 0, new: 0, changed: 0, same: 0, duplicate: 0, skipped: 0, refused: 0 },
      reasons: s?.reasons ?? [], sections: s?.sections ?? [], links: s?.links ?? { total: 0, resolved: 0, unresolved: 0, ambiguous: 0 },
      result: r.result ?? null,
      committed_at: r.state === 'done' && r.committed_at ? isoZ(r.committed_at) : null,
      undone_at: r.undone_at ? isoZ(r.undone_at) : null,
      // a started undo can always be finished by the owner (even after the 24 hours); undo_until is only for starting one
      undo: r.undo_started_at ? { started_at: isoZ(r.undo_started_at), done: r.undone_at ? (r.undo_progress?.total ?? 0) : (r.undo_progress?.processed ?? 0), total: r.undo_progress?.total ?? 0, finished: r.undone_at !== null } : null,
      undo_until: r.undo_open && r.committed_at ? isoZ(new Date(r.committed_at.getTime() + UNDO_HOURS * 3600_000)) : null,
    };
  }

  /** The person's own imports, newest first: no state given means every one that has not expired; at most LIST_MAX. Never holds the items (file names or text). */
  async list(userId: string, q: URLSearchParams) {
    const state = q.get('state');
    if (state !== null && !RUN_STATES.includes(state)) throw new ApiError(422, 'validation_failed', 'Some fields need fixing.', { fields: [{ field: 'state', code: 'bad_format', message: `state must be one of ${RUN_STATES.join(', ')}.` }] });
    const rows = await this.withUserAt(userId, async (c) => (await c.query(
      `select i.id, i.user_id, i.place, i.team_id, i.state, i.created_at, i.expires_at, i.plan_at::text as plan_at, i.summary, i.result,
              i.committed_at, i.undone_at, i.undo_started_at, i.undo_progress, (i.state = 'done' and i.undone_at is null and i.undo_started_at is null and i.committed_at is not null and nyx.now() < i.committed_at + interval '24 hours') as undo_open,
              case i.place when 'mine' then 'Mine' when 'company' then coalesce((select value from nyx.config where key = 'company_name'), 'Company')
                           else coalesce((select t.name from nyx.teams t where t.id = i.team_id), '') end as place_name
         from nyx.imports i where i.user_id = $1 and i.state <> 'uploading'
          and (case when i.state = 'previewed' and i.expires_at <= now() then 'expired' else i.state end) = coalesce($2::text, (case when i.state = 'previewed' and i.expires_at <= now() then 'expired' else i.state end))
          and ($2::text is not null or not (i.state = 'expired' or (i.state = 'previewed' and i.expires_at <= now())))
        order by i.created_at desc, i.id limit $3`, [userId, state, LIST_MAX])).rows as Row[]);
    const runs = rows.map((r) => this.runJson(r)).filter((r) => (state === null ? r.state !== 'expired' : r.state === state));
    return { imports: runs.slice(0, LIST_MAX) };
  }

  async get(userId: string, id: string) {
    const r = await this.load(userId, id);
    if (!r) throw notFound();
    return this.runJson(r);
  }

  async items(userId: string, id: string, q: URLSearchParams) {
    const action = q.get('action');
    if (action !== null && !['new', 'changed', 'same', 'duplicate', 'skipped', 'refused'].includes(action)) throw new ApiError(400, 'bad_request', 'action must be new, changed, same, duplicate, skipped or refused.');
    const lraw = q.get('limit');
    if (lraw !== null && (!/^\d+$/.test(lraw) || +lraw < 1 || +lraw > 500)) throw new ApiError(400, 'bad_request', 'limit must be 1 to 500.');
    const limit = lraw === null ? 100 : +lraw;
    const r = await this.load(userId, id);
    if (!r) throw notFound();
    const all = (await withUser(this.pool, userId, async (c) => (await c.query('select items from nyx.imports where id = $1 and user_id = $2', [id, userId])).rows[0]?.items)) as ItemRow[] | null;
    const rows = (all ?? []).filter((i) => action === null || i.action === action);
    let offset = 0;
    const cur = q.get('cursor');
    if (cur) {
      let d: { h?: string; o?: number } | null = null;
      try { d = JSON.parse(Buffer.from(cur, 'base64url').toString('utf8')); } catch { /* bad cursor */ }
      const h = createHash('sha256').update(`${id}|${action}|${limit}`).digest('hex').slice(0, 16);
      if (!d || d.h !== h || !Number.isSafeInteger(d.o) || (d.o as number) < 0) throw new ApiError(400, 'bad_request', 'That cursor is not valid.');
      offset = d.o as number;
    }
    const page = rows.slice(offset, offset + limit);
    const more = offset + limit < rows.length;
    const h = createHash('sha256').update(`${id}|${action}|${limit}`).digest('hex').slice(0, 16);
    return { items: page, next_cursor: more ? Buffer.from(JSON.stringify({ h, o: offset + limit })).toString('base64url') : null };
  }

  // ------------------------------------------------------------ the upload and the preview
  private stageDir(id: string) { return join(this.dir, id); }
  private async rmStage(id: string) { await fsp.rm(this.stageDir(id), { recursive: true, force: true }); this.forget(id); }
  private forget(id: string) { const b = this.bytesById.get(id); if (b !== undefined) { this.stagedTotal -= b; this.bytesById.delete(id); } }
  private record(id: string, bytes: number) { this.forget(id); this.bytesById.set(id, bytes); this.stagedTotal += bytes; }

  /**
   * Streams the request body into staging, plans it (the dry run), and answers with the previewed run. `fixed` is the place a one-time address
   * carries; otherwise the `place` part decides (mine by default). On any failure the staged files are removed and the run is marked failed.
   */
  async upload(userId: string, req: http.IncomingMessage, fixed?: PlaceSpec) {
    const r = await this.reserve(userId);
    return this.uploadInner(userId, r, req, fixed);
  }

  /** The upload address: checks the token, makes room for the upload (so a refusal for room never uses the token up), then uses the token once. null: not a good token. */
  async uploadWithToken(token: string, req: http.IncomingMessage) {
    const t = await this.peekToken(token);
    if (!t) return null;
    const r = await this.reserve(t.userId);
    if (!(await this.consumeToken(t.id))) { await r.abort(); return null; }
    return this.uploadInner(t.userId, r, req, t.place);
  }

  /** A folder this process owns and nobody else can enter. */
  private async ensureDir(): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const st = await fsp.lstat(this.dir);
    const me = process.getuid?.();
    if (!st.isDirectory() || (me !== undefined && st.uid !== me)) throw Object.assign(new Error('import_dir_unsafe'), { code: 'import_dir_unsafe' });
    if (st.mode & 0o077) await fsp.chmod(this.dir, 0o700);
  }

  /** For tests and the log: what is staged now, by the running total. */
  stagedNow(): { bytes: number; imports: number } { return { bytes: this.stagedTotal, imports: this.bytesById.size }; }

  /** Bytes in one folder (a walk of that folder only). */
  private async dirBytes(d: string): Promise<number> {
    let n = 0;
    let es: import('node:fs').Dirent[] = [];
    try { es = await fsp.readdir(d, { withFileTypes: true }); } catch { return 0; }
    for (const e of es) n += e.isDirectory() ? await this.dirBytes(join(d, e.name)) : e.isFile() ? (await fsp.lstat(join(d, e.name)).then((x) => x.size).catch(() => 0)) : 0;
    return n;
  }
  // Known and accepted: loadUsage() walks while uploads may be starting or ending, so for the moment it takes the running total can be off by what
  // changed meanwhile; the next sweep (hourly) makes it true again. The per-person check reads the database, not this total, so it never drifts.
  /** The running totals, started from what is on disk (once at first use, and again after each sweep). */
  private async loadUsage(): Promise<void> {
    const m = new Map<string, number>();
    let names: string[] = [];
    try { names = await fsp.readdir(this.dir); } catch { /* none yet */ }
    for (const n of names) if (UUID_RE.test(n)) m.set(n, await this.dirBytes(join(this.dir, n)));
    this.bytesById = m; this.stagedTotal = [...m.values()].reduce((a, c) => a + c, 0);
  }

  /**
   * Room for one more upload: this server's slots, the disk it may use, and the person's five. The row 'uploading' is made in the same
   * transaction as the count, under a lock on the person, so parallel uploads cannot pass the limit together.
   */
  private async reserve(userId: string): Promise<{ id: string; grant: number; abort(): Promise<void>; done(): void }> {
    if (this.active >= (this.cfg.maxActive ?? MAX_ACTIVE_UPLOADS)) throw new ApiError(503, 'busy', 'Nyx is receiving several large uploads right now. Try again in a minute.', {}, { 'retry-after': '30' });
    this.active++;
    let released = false;
    const done = () => { if (!released) { released = true; this.active--; } };
    try {
      try { await this.ensureDir(); } catch (e) { throw (e as { code?: string }).code === 'import_dir_unsafe' ? new ApiError(503, 'unavailable', 'Imports are not available right now.') : e; }
      await (this.usageReady ??= this.loadUsage());
      // this upload and the others in flight each may bring up to maxBytes; what is staged already is counted from the running total
      if (this.stagedTotal + this.active * this.limits.maxBytes > (this.cfg.maxStagedBytes ?? MAX_STAGED_BYTES)) throw new ApiError(503, 'busy', 'Nyx is holding a lot of uploaded files right now. Try again in a minute.', {}, { 'retry-after': '60' });
      const id = randomUUID();
      let grant = 0;
      const ok = await withUser(this.pool, userId, async (c) => {
        await c.query('select pg_advisory_xact_lock(hashtextextended($1, 7002))', [userId]);
        const q = (await c.query(
          `select count(*)::int as n, coalesce(sum(staged_bytes) filter (where state <> 'uploading'), 0)::bigint as held,
                  coalesce(sum(reserved_bytes) filter (where state = 'uploading'), 0)::bigint as reserved
             from nyx.imports where user_id = $1 and (state in ('uploading', 'committing') or (state = 'previewed' and expires_at > now()))`, [userId])).rows[0];
        if (q.n >= MAX_LIVE_PER_PERSON) return 'count';
        // One person's share of the disk is one budget: what their imports hold, less what their uploads in flight were each given. This upload
        // is given what is left (up to the most a zip may unpack to), so parallel uploads by one person cannot add up to more than the share.
        const left = (this.cfg.maxPersonBytes ?? MAX_PERSON_BYTES) - Number(q.held) - Number(q.reserved);
        if (left < this.limits.maxBytes) return 'bytes';
        grant = Math.min(this.limits.maxUncompressed, left);
        await c.query("insert into nyx.imports (id, user_id, place, state, reserved_bytes) values ($1, $2, 'mine', 'uploading', $3)", [id, userId, grant]);
        return 'ok';
      });
      if (ok === 'count') throw new ApiError(429, 'too_many_imports', 'You have several imports open. Commit or cancel one first.', {}, { 'retry-after': '60' });
      if (ok === 'bytes') throw new ApiError(429, 'too_much_staged', 'Your open imports already hold a lot of files. Commit or cancel one first.', {}, { 'retry-after': '60' });
      return { id, grant, done, abort: async () => { done(); await withUser(this.pool, userId, (c) => c.query("update nyx.imports set state = 'failed' where id = $1 and state = 'uploading'", [id])).catch(() => {}); } };
    } catch (e) { done(); throw e; }
  }

  private async uploadInner(userId: string, r: { id: string; grant: number; done(): void }, req: http.IncomingMessage, fixed?: PlaceSpec) {
    const id = r.id;
    try {
      let early: PlaceSpec | null = fixed ?? null;
      // what a zip may unpack to is also bounded by the room this server has left for it
      const room = (this.cfg.maxStagedBytes ?? MAX_STAGED_BYTES) - this.stagedTotal - (this.active - 1) * this.limits.maxBytes;
      const staged = await receive(req, this.stageDir(id), { ...this.limits, maxUncompressed: Math.max(0, Math.min(this.limits.maxUncompressed, room, r.grant)) }, {
        // a `place` that arrives before the files is checked before the rest is read
        onPlace: fixed ? undefined : async (v) => { early = parsePlace(v); await this.checkRights(userId, early); },
      });
      const place = fixed ?? early ?? parsePlace(staged.place);
      await this.checkRights(userId, place);
      const now = Date.now();
      const { summary, items, rejects } = await this.preview(userId, id, place, staged, now);
      // Keep only what the commit needs: the zip, and every file the importer refused (a secret's text is never to stay on disk), are not.
      await fsp.rm(join(this.stageDir(id), 'upload.zip'), { force: true });
      for (const k of rejects) await fsp.rm(join(this.stageDir(id), 'files', k), { force: true });
      const bytes = await this.dirBytes(this.stageDir(id));
      this.record(id, bytes);
      await withUser(this.pool, userId, (c) => c.query(
        "update nyx.imports set place = $2, team_id = $3, state = 'previewed', summary = $4, items = $5, plan_at = $6, expires_at = now() + make_interval(hours => $7), staged_bytes = $8 where id = $1",
        [id, place.place, place.teamId, JSON.stringify(summary), JSON.stringify(items), now, IMPORT_TTL_HOURS, bytes]));
      return await this.get(userId, id);
    } catch (e) {
      await this.rmStage(id).catch(() => {});
      await withUser(this.pool, userId, (c) => c.query("update nyx.imports set state = 'failed' where id = $1 and state = 'uploading'", [id])).catch(() => {});
      if (e instanceof ApiError) throw e;
      // Whatever else went wrong, only its code leaves here: a database or file error can quote a name or a value, and the caller logs messages.
      const code = (e as { code?: string }).code;
      throw Object.assign(new Error(typeof code === 'string' ? code : 'import_failed'), { code });
    } finally { r.done(); }
  }

  /** `ledgerId` (the run's own id) is given only by the commit: the pages it writes are noted for undo. */
  private sinkFor(userId: string, p: PlaceSpec, runId: string, ledgerId?: string): Sink {
    return p.place === 'mine' ? new PgSink(this.pool, userId, { wiki: SOURCE_WIKI, importId: runId, ledgerId }) : new SharedSink(this.pool, userId, { place: p.place, teamId: p.teamId }, { importId: runId, ledgerId });
  }
  private rootOf(id: string): string { return join(this.stageDir(id), 'files'); }

  private async preview(userId: string, id: string, place: PlaceSpec, staged: Staged, now: number) {
    const sink = this.sinkFor(userId, place, id);
    let plan: Plan;
    try { plan = await buildPlanOffThread(this.rootOf(id), await sink.existing(), { now, sections: true, ext: NOTE_EXT }); } catch (e) {
      if (e instanceof ImportError) throw new ApiError(422, 'unreadable_upload', 'Nyx could not read that folder.');
      throw e;
    }
    // Refused notes: a blanked copy goes to its own folder (when the secrets can be taken out) and the original is deleted at once, so no refused
    // text stays on disk. Only where the secrets were (line and kind in words) is kept, with the row.
    const secretKeys = plan.rejects.filter((r) => r.why === 'secret').map((r) => r.key);
    // A failure in the worker is that note's own (blankOffThread says so per note); it never takes the other notes of the upload with it.
    const devBudget = devBlankBudget();
    const reports = secretKeys.length ? await blankOffThread(this.rootOf(id), this.blankedOf(id), secretKeys, { budgetMs: this.cfg.blankBudgetMs, maxChecks: devBudget?.maxChecks, totalMs: this.cfg.blankTotalMs, limitMb: this.cfg.blankLimitMb }) : [];
    const secrets = new Map<string, SecretSpot[]>(secretKeys.map((k) => [k, []]));
    for (const r of reports) secrets.set(r.key, r.found.length || r.blanked ? r.found : [{ line: null, kind: UNREADABLE_KIND }]);
    // the rule: a refused file with no blanked copy carries a kind that says it cannot be released, whatever the reason
    for (const r of reports) if (!r.blanked && !(secrets.get(r.key) ?? []).some((x) => NOT_RELEASABLE.includes(x.kind))) secrets.set(r.key, [...(secrets.get(r.key) ?? []), { line: null, kind: STILL_SECRET }]);
    for (const k of secretKeys) if (!reports.some((r) => r.key === k)) secrets.set(k, [{ line: null, kind: STILL_SECRET }]); // the worker failed: refused, nothing kept
    for (const k of secretKeys) {
      await fsp.rm(join(this.rootOf(id), k), { force: true }); // whatever happened above, no refused original stays
      if (!reports.some((r) => r.key === k && r.blanked)) await fsp.rm(join(this.blankedOf(id), k), { force: true }); // and a note that is not blanked leaves no copy either
    }
    const { items, summary } = classify(plan, staged, secrets);
    return { items, rejects: plan.rejects.filter((r) => r.why !== 'secret').map((r) => r.key), summary: { ...summary, links: await this.linkSummary(userId, plan) } satisfies Summary };
  }

  private blankedOf(id: string): string { return join(this.stageDir(id), 'blanked'); }

  private async linkSummary(userId: string, plan: Plan): Promise<Summary['links']> {
    const c = plan.counts;
    let resolved = c.links_by_title + c.links_by_alias + c.links_by_filename + c.links_by_path;
    let unresolved = c.links_unresolved + c.links_to_refused;
    // A link no page of this upload answers may still name a page the person can read.
    if (plan.unresolved.size) {
      const keys = [...plan.unresolved.keys()].map((k) => k.toLowerCase());
      const hit = await withUser(this.pool, userId, async (cl) => new Set((await cl.query(
        'select distinct c.key from nyx.link_candidates($1::text[]) c join nyx.pages q on q.id = c.page_id', [keys])).rows.map((r) => r.key as string)));
      for (const [t, times] of plan.unresolved) if (hit.has(t.toLowerCase())) { resolved += times; unresolved -= times; }
    }
    return { total: c.links_total, resolved, unresolved, ambiguous: c.links_ambiguous };
  }

  // ------------------------------------------------------------ release a refused note, with its secrets taken out
  /**
   * Moves refused notes into the import, as their blanked copies (reason `secret_blanked`), and works out the preview again. Only while the run is
   * previewed. A path that is not a refused note of this run, or whose secrets could not be taken out, is 422 with the list (`paths`, and `refused`:
   * each path with its code). With `partial`, the others are released and the answer names each refused path; it is 422 only when none of the paths
   * could be released (a path already released counts as released). Asking again is a no-op.
   * The run is locked for the whole change, so a commit cannot start in the middle of it.
   */
  async release(userId: string, id: string, paths: unknown, opts: { partial?: boolean } = {}): Promise<{ run: Awaited<ReturnType<ImportService['get']>>; released: string[]; asIs: string[]; refused: { path: string; code: ReleaseRefusal }[] }> {
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > 5000 || paths.some((p) => typeof p !== 'string' || p.length > 2000)) {
      throw new ApiError(422, 'validation_failed', 'Some fields need fixing.', { fields: [{ field: 'paths', code: 'bad_format', message: 'paths must be a list of file paths.' }] });
    }
    if (!UUID_RE.test(id)) throw notFound();
    const want = [...new Set(paths as string[])];
    // Files are moved into place only once the plan needs them (it reads them), and moved back unless the change COMMITs: the failure of the commit itself is caught below.
    const moved: string[] = [];
    const refused: { path: string; code: ReleaseRefusal }[] = []; const already: string[] = []; const released: string[] = []; const asIs = new Set<string>();
    const putBack = async () => { for (const p of moved.splice(0)) await fsp.rename(join(this.rootOf(id), p), join(this.blankedOf(id), p)).catch(() => {}); };
    let done: boolean;
    try {
    done = await withUser(this.pool, userId, async (c) => {
      const row = (await c.query(
        `select i.state, i.expires_at, i.place, i.team_id, i.plan_at::text as plan_at, i.summary, i.items from nyx.imports i where i.id = $1 and i.user_id = $2 and i.state <> 'uploading' for update`, [id, userId])).rows[0];
      if (!row) throw notFound();
      if (row.state !== 'previewed') throw new ApiError(409, 'not_previewed', 'That import is not waiting for a decision.');
      if (new Date(row.expires_at).getTime() <= Date.now()) throw new ApiError(409, 'expired', 'That import has expired. Upload it again.');
      const items = row.items as ItemRow[];
      const byPath = new Map(items.map((i) => [i.path, i]));
      const todo: string[] = [];
      refused.length = 0; already.length = 0; released.length = 0; asIs.clear();
      for (const p of want) {
        const it = byPath.get(p);
        if (it && nameOnly(it)) asIs.add(p);
        if (it && it.reason === 'secret_blanked') { already.push(p); continue; } // already released
        const why: ReleaseRefusal | null = !it || it.action !== 'refused' ? 'not_held' : heldWhy(it) ?? (existsSync(join(this.blankedOf(id), p)) ? null : 'unreadable');
        if (why) refused.push({ path: p, code: why }); else todo.push(p);
      }
      if (refused.length && (!opts.partial || (!todo.length && !already.length))) {
        const e = echoRefused(refused);
        throw new ApiError(422, 'cannot_release', 'Some of those files cannot be released.', { paths: e.refused.map((x) => x.path), refused: e.refused, more: e.more });
      }
      released.push(...todo);
      if (!todo.length) return false;
      try {
      for (const p of todo) {
        const to = join(this.rootOf(id), p);
        await fsp.mkdir(dirname(to), { recursive: true, mode: 0o700 });
        await fsp.rename(join(this.blankedOf(id), p), to);
        moved.push(p);
      }
      const place: PlaceSpec = row.place === 'mine' ? { place: 'mine', teamId: null } : row.place === 'company' ? { place: 'company', teamId: null } : { place: 'team', teamId: row.team_id };
      const allow = new Set([...items.filter((i) => i.reason === 'secret_blanked').map((i) => i.path), ...todo]);
      let plan: Plan;
      try { plan = await buildPlanOffThread(this.rootOf(id), await this.sinkFor(userId, place, id).existing(), { now: Number(row.plan_at ?? Date.now()), sections: true, ext: NOTE_EXT, allow }); } catch (e) {
        if (e instanceof ImportError) throw new ApiError(422, 'unreadable_upload', 'Nyx could not read that folder.');
        throw e;
      }
      const planned = new Map(plan.items.map((i) => [i.key, i]));
      const rejected = new Map(plan.rejects.map((r) => [r.key, r.why as string]));
      const next: ItemRow[] = items.map((it) => {
        if (!allow.has(it.path)) return it;
        const pi = planned.get(it.path);
        // not a note after all (a refused note can be too big to import, which the secret check comes before): listed with what the planner says
        if (!pi) return { ...it, action: 'skipped' as const, reason: rejected.get(it.path) ?? 'unreadable' };
        return { ...planRow(pi), reason: 'secret_blanked', ...(it.secret ? { secret: it.secret } : {}) };
      });
      markSharedTitles(next);
      const summary: Summary = { ...summarize(next), links: await this.linkSummary(userId, plan) };
      await c.query('update nyx.imports set summary = $2, items = $3 where id = $1', [id, JSON.stringify(summary), JSON.stringify(next)]);
      } catch (e) { // the change did not happen: the files go back where they were
        await putBack();
        throw e;
      }
      return true;
    });
    } catch (e) { await putBack(); released.length = 0; throw e; } // including a failed COMMIT, after the callback returned
    void done;
    const all = [...already, ...released];
    return { run: await this.get(userId, id), released: all, asIs: all.filter((p) => asIs.has(p)), refused };
  }

  // ------------------------------------------------------------ commit
  async commit(userId: string, id: string) {
    const r = await this.load(userId, id);
    if (!r) throw notFound();
    if (r.state === 'done') return this.runJson(r);
    if (r.state === 'committing') { const p = this.inflight.get(id); return p ? p : this.runJson(r); }
    if (r.state !== 'previewed') throw new ApiError(409, 'not_previewed', 'That import is not waiting for a decision.');
    if (r.expires_at.getTime() <= Date.now()) throw new ApiError(409, 'expired', 'That import has expired. Upload it again.');
    const claimed = await withUser(this.pool, userId, async (c) => (await c.query('select * from nyx.import_commit_start($1)', [id])).rows[0]);
    if (!claimed) { // someone else's commit of the same run won the race: it is the same run
      const again = await this.load(userId, id);
      if (!again) throw notFound();
      if (again.state === 'committing' || again.state === 'done') { const p = this.inflight.get(id); return p && again.state === 'committing' ? p : this.runJson(again); }
      throw new ApiError(409, 'not_previewed', 'That import is not waiting for a decision.');
    }
    // the summary of the claim is the one that counts: a release that ran just before the claim got through has changed it since `load`
    return this.run(userId, { ...r, summary: claimed.summary as Summary, state: 'committing' });
  }

  private run(userId: string, r: Row) {
    // A live commit keeps its heartbeat fresh while it plans and while a batch is slow, so no sweep takes it for a dead one.
    const beat = setInterval(() => { void withUser(this.pool, userId, (c) => c.query('update nyx.imports set heartbeat_at = now() where id = $1', [r.id])).catch(() => {}); }, 30_000);
    beat.unref();
    const p: Promise<ReturnType<ImportService['runJson']>> = this.runCommit(userId, r).finally(() => {
      clearInterval(beat);
      if (this.inflight.get(r.id) === p) this.inflight.delete(r.id); // only this run's own entry
    });
    this.inflight.set(r.id, p);
    return p;
  }

  private async runCommit(userId: string, r: Row) {
    const id = r.id;
    const place: PlaceSpec = r.place === 'mine' ? { place: 'mine', teamId: null } : r.place === 'company' ? { place: 'company', teamId: null } : { place: 'team', teamId: r.team_id! };
    const giveBack = async (code: string, msg: string, status: number): Promise<never> => {
      await withUser(this.pool, userId, (c) => c.query("select nyx.import_commit_giveback($1, 'previewed')", [id])).catch(() => {});
      throw new ApiError(status, code, msg);
    };
    try {
      // the commit re-plans against what the database holds now, so a restarted commit finds its own earlier pages as unchanged
      const root = this.rootOf(id);
      if (!existsSync(root)) {
        await withUser(this.pool, userId, (c) => c.query("select nyx.import_commit_giveback($1, 'expired')", [id]));
        throw new ApiError(409, 'expired', 'The files of that import are gone. Upload it again.');
      }
      const watching = new Watching(this.sinkFor(userId, place, `${id}-${randomBytes(4).toString('hex')}`, id),
        () => withUser(this.pool, userId, (c) => c.query('update nyx.imports set heartbeat_at = now() where id = $1', [id])).then(() => {}),
        async (n) => this.cfg.afterChunk?.(id, n));
      // Notes released with their secrets taken out are let past the refusal; each is checked once more here, and one that is no longer clean stays out.
      const allow = new Set<string>();
      const rows = (await withUser(this.pool, userId, async (c) => (await c.query('select items from nyx.imports where id = $1 and user_id = $2', [id, userId])).rows[0]?.items)) as ItemRow[] | null;
      for (const it of rows ?? []) {
        // A refused note that is not released has no business among the files (it would be a blanked copy a failed release left behind).
        if (it.reason !== 'secret_blanked') { if (it.action === 'refused' && it.secret?.length) await fsp.rm(join(root, it.path), { force: true }); continue; }
        const f = join(root, it.path);
        let clean = false;
        // the content and the path are both looked at: a secret in the path would be the page title and source id
        try { clean = detectSecrets(it.path).length === 0 && detectSecrets(await fsp.readFile(f, 'utf8')).length === 0; } catch { /* gone */ }
        if (clean) allow.add(it.path); else await fsp.rm(f, { force: true });
      }
      const plan = await buildPlanOffThread(root, await watching.existing(), { now: Number(r.plan_at ?? Date.now()), sections: true, ext: NOTE_EXT, allow });
      await applyPlan(plan, watching);
      if (watching.died) throw new DiedError();
      if (watching.threw) return await giveBack('unavailable', 'Nyx could not finish the import just now. Nothing is lost or doubled: commit again.', 503);
      const prev = r.summary!;
      // What an earlier, interrupted run of THIS import wrote is in the ledger (nyx.import_pages), not the gap between the preview and the new plan: the gap
      // is also what another import or an edit did to those pages since the preview, and none of that is this import's work.
      const ledger = (await withUser(this.pool, userId, (c) => c.query('select kind, n from nyx.import_ledger_counts($1)', [id]))).rows as { kind: string; n: number }[];
      const ledgered = (...kinds: string[]) => ledger.filter((l) => kinds.includes(l.kind)).reduce((a, l) => a + l.n, 0);
      const priorCreated = Math.max(0, ledgered('created') - watching.creates);
      const priorUpdated = Math.max(0, ledgered('changed', 'revived') - watching.updates);
      const result: ImportResult = {
        created: watching.creates + priorCreated, updated: watching.updates + priorUpdated,
        unchanged: Math.max(0, plan.counts.unchanged - priorCreated - priorUpdated),
        skipped: Math.max(0, prev.counts.skipped - prev.archived_in_preview) + watching.lost + Math.max(0, plan.counts.changed_since_plan - watching.stale),
        refused: prev.counts.refused, archived_left_alone: plan.counts.left_archived,
        links_resolved: prev.links.resolved, links_unresolved: prev.links.unresolved,
      };
      await this.withUserAt(userId, (c) => c.query('select nyx.import_commit_finish($1, $2::jsonb)', [id, JSON.stringify(result)]));
      await this.rmStage(id);
      return this.runJson((await this.load(userId, id))!);
    } catch (e) {
      if (e instanceof DiedError) throw new ApiError(503, 'unavailable', 'Stopped.'); // a killed server leaves state committing; the sweep resumes it
      if (e instanceof ApiError) throw e;
      return await giveBack('unavailable', 'Nyx could not finish the import just now. Nothing is lost or doubled: commit again.', 503);
    }
  }

  // ------------------------------------------------------------ undo
  /** Takes back what a committed import wrote, within 24 hours (migration 033, nyx.import_undo): see there for the rules. Answers counts and ids, never text. */
  async undo(userId: string, id: string) {
    if (!UUID_RE.test(id)) throw notFound();
    const today = new Date(this.cfg.clock ? this.cfg.clock.now() : Date.now()).toISOString().slice(0, 10);
    const limit = this.cfg.undoBatch ?? UNDO_BATCH;
    let res: Record<string, any>;
    for (let batch = 1; ; batch++) {
      res = await this.undoBatch(userId, id, today, limit, batch);
      if (res.done) break;
    }
    const u = { archived: res.archived as number, restored: res.restored as number, kept_edited: res.kept_edited as number, kept_ids: res.kept_ids as string[], kept: res.kept as { id: string; reason: string }[] };
    return { import: await this.get(userId, id), undo: u, already_undone: res.already === true, message: res.already === true ? `That import has already been undone. ${undoWords(u)}` : undoWords(u) };
  }

  /** One batch of an undo, in its own transaction; a deadlock (40P01) or serialization failure is tried again a few times, then 503 busy. */
  private async undoBatch(userId: string, id: string, today: string, limit: number, batch: number): Promise<Record<string, any>> {
    for (let attempt = 1; ; attempt++) {
      try {
        if (this.cfg.onUndoBatch?.({ importId: id, batch, attempt }) === 'die') throw new DiedError();
        return await this.withUserAt(userId, async (c) => (await c.query('select nyx.import_undo($1, $2::date, $3) as u', [id, today, limit])).rows[0].u, UNDO_BATCH_TIMEOUT_MS);
      } catch (e) {
        const x = e as { code?: string; hint?: string };
        if (e instanceof DiedError) throw new ApiError(503, 'unavailable', 'Stopped.');
        if (x.code === '40P01' || x.code === '40001') {
          if (attempt < UNDO_TRIES) { await new Promise((r) => setTimeout(r, 50 * attempt)); continue; }
          throw new ApiError(503, 'busy', 'Nyx is busy with those pages right now. Try the undo again in a moment; what was done stays done.');
        }
        if (x.code === 'NX404') throw notFound();
        if (x.code === 'NX403') throw new ApiError(403, 'not_yours', 'Only an owner or curator of that place can undo this import.');
        if (x.code === 'NX409') {
          const words: Record<string, string> = {
            not_done: 'That import has not been committed, so there is nothing to undo.',
            too_late: 'That import was committed more than 24 hours ago and can no longer be undone.',
          };
          const code = x.hint ?? 'not_done';
          throw new ApiError(409, code, words[code] ?? words.not_done);
        }
        throw e;
      }
    }
  }

  // ------------------------------------------------------------ cancel
  async cancel(userId: string, id: string) {
    const r = await this.load(userId, id);
    if (!r) throw notFound();
    if (r.state === 'cancelled' || r.state === 'expired') return this.runJson(r);
    if (r.state === 'done' || r.state === 'committing') throw new ApiError(409, 'not_cancellable', 'That import is already being written or finished.');
    const n = await withUser(this.pool, userId, async (c) => (await c.query(
      "update nyx.imports set state = 'cancelled' where id = $1 and user_id = $2 and state in ('previewed', 'failed') returning id", [id, userId])).rowCount);
    if (n) await this.rmStage(id); // only when this call ended it: a commit that just started needs its files
    if (!n) { const again = await this.load(userId, id); if (!again) throw notFound(); return this.runJson(again); }
    return this.get(userId, id);
  }

  // ------------------------------------------------------------ tokens
  /** A one-time upload address part: `<id>.<secret>`. Only the secret's hash is stored. */
  async createToken(userId: string, p: PlaceSpec): Promise<{ token: string; expires_at: string }> {
    await this.checkRights(userId, p);
    const id = randomUUID();
    const secret = randomBytes(32);
    const expires = new Date(Date.now() + TOKEN_MINUTES * 60_000);
    // The person may add a row for themselves and read none, so nothing is read back.
    await withUser(this.pool, userId, (c) => c.query(
      'insert into nyx.import_tokens (id, secret_hash, user_id, place, team_id, expires_at) values ($1, $2, $3, $4, $5, $6)',
      [id, sha256(secret), userId, p.place, p.teamId, expires]));
    return { token: `${id}.${secret.toString('base64url')}`, expires_at: isoZ(expires) };
  }

  /** What a good token is bound to, without using it. null for anything else (wrong, used, expired, malformed, not the canonical spelling): one answer. */
  async peekToken(token: string): Promise<{ id: string; userId: string; place: PlaceSpec } | null> {
    const m = TOKEN_RE.exec(token);
    if (!m) return null;
    const raw = Buffer.from(m[2], 'base64url');
    if (raw.toString('base64url') !== m[2]) return null; // one spelling per secret (the last character carries spare bits)
    const peek = await withUser(this.pool, null, async (c) => (await c.query('select * from nyx.import_token_peek($1)', [m[1]])).rows[0]);
    // Always compare something of the right size, so a missing token takes the same path as a wrong secret.
    const stored: Buffer = peek ? peek.secret_hash : Buffer.alloc(32);
    const same = timingSafeEqual(sha256(raw), stored);
    if (!peek || !same) return null;
    return { id: m[1], userId: peek.user_id, place: peek.place === 'mine' ? { place: 'mine', teamId: null } : peek.place === 'company' ? { place: 'company', teamId: null } : { place: 'team', teamId: peek.team_id } };
  }
  /** Uses the token up. false when somebody else got there first (or it has lapsed). */
  async consumeToken(id: string): Promise<boolean> {
    return !!(await withUser(this.pool, null, async (c) => (await c.query('select * from nyx.import_token_consume($1)', [id])).rows[0]));
  }

  // ------------------------------------------------------------ housekeeping
  /** Ends what is overdue and removes staged files nobody can use any more. Safe to run any time, by any number of servers. */
  async sweep(): Promise<{ removed: number }> {
    const live = new Set((await withUser(this.pool, null, async (c) => (await c.query('select * from nyx.import_sweep() as id')).rows)).map((r) => r.id as string));
    let removed = 0;
    let names: string[] = [];
    try { names = await fsp.readdir(this.dir); } catch { return { removed }; }
    for (const n of names) {
      if (!UUID_RE.test(n) || live.has(n)) continue;
      const age = Date.now() - ((await fsp.stat(join(this.dir, n)).catch(() => null))?.mtimeMs ?? 0);
      if (age < (this.cfg.sweepGraceMs ?? 600_000)) continue; // an upload whose row came after the list above
      await fsp.rm(join(this.dir, n), { recursive: true, force: true });
      removed++;
    }
    await this.loadUsage(); // once an hour the totals are made true again from the disk
    return { removed };
  }

  /** A commit whose server stopped is finished by whoever finds it first. Returns how many it took over. */
  async resumeStuck(staleSeconds = STALE_COMMIT_SECONDS): Promise<number> {
    const rows = (await withUser(this.pool, null, async (c) => (await c.query('select * from nyx.import_claim_stuck($1)', [staleSeconds])).rows)) as { id: string; user_id: string }[];
    let took = 0;
    for (const s of rows) {
      if (this.inflight.has(s.id)) continue; // this server is still running it: the claim only renewed its heartbeat
      const r = await this.load(s.user_id, s.id);
      if (r && r.state === 'committing') { took++; await this.run(s.user_id, r).catch(() => {}); }
    }
    return took;
  }

  /** Runs the sweep at start and every hour, and looks for stuck commits every two minutes. The timers never keep the process alive. */
  start(): { stop(): void } {
    const safe = (f: () => Promise<unknown>) => () => { f().catch((e) => console.error('import housekeeping failed:', (e as { code?: string }).code ?? 'error')); };
    const sweep = safe(() => this.sweep()); const resume = safe(() => this.resumeStuck());
    sweep();
    const a = setInterval(sweep, 3_600_000); const b = setInterval(resume, 120_000);
    a.unref(); b.unref();
    return { stop: () => { clearInterval(a); clearInterval(b); } };
  }
}
class DiedError extends Error {}
