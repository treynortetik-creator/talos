// The pure core of the importer: scan -> read -> refuse secrets -> parse -> links -> plan -> (apply through a Sink).
// No database here. The write path is the `Sink` interface; tests use an in-memory one.
//
// Idempotent by design: a note's key is its path inside the folder (NFC, forward slashes); its hash covers what is
// written that can change (title, the file's own aliases, body; not dates, not the file-name alias). Same hash -> nothing. Changed and untouched in Nyx -> update.
// Changed and edited in Nyx -> left alone. Archived -> stays archived. A file that left the folder -> nothing.
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import * as fs from 'node:fs';
import { basename, join } from 'node:path';
import { STILL_SECRET } from './blank.ts';
import { ImportError, bump, cmp, fold, newCounts, stemOf, type CountKey, type Counts } from './common.ts';
import { LinkIndex, extractLinks, fileNameAliases, type NoteRef, type RefusedRef } from './links.ts';
import { cutAtWord, parseNote, type ParsedNote } from './parse.ts';
import { readEntry, scanFolder, type ScanEntry } from './scan.ts';
import { accountLike, detectSecrets, detectSecretsDetailed, secretFileName } from './secrets.ts';

/** One constant: add the file name to a page's aliases (when it differs from the title) so [[file-name]] links still work. */
export const ADD_FILENAME_ALIAS = true;

/** `foreign`: the page carries another wiki's stamp. It is left alone and counted. */
export interface ExistingNote { key: string; hash: string; archived: boolean; editedInNyx: boolean; foreign?: boolean; pageId?: string;
  /** An archived page that an undo of this person's import put away and nobody touched since: an import of the same folder brings it back. */
  revivable?: boolean }
/**
 * created/updated/checkedDate/reviewBy/source/sourceDate are insert-only (on an update reviewBy is applied only through staleAfter,
 * oneLine only when not null). `aliases` are the file's plus (maybe) the file name. `superseded`: the page is to be archived
 * (right after the insert, or after the update) through the core's own archive path.
 */
export interface NoteWrite {
  key: string; title: string; aliases: string[]; created: string; updated: string; checkedDate: string | null; reviewBy: string | null;
  oneLine: string | null; staleAfter: string | null; source: string; sourceDate: string | null; superseded: boolean; body: string; hash: string;
  /** The folder path as the page's section ("Projects / Atlas"), set on insert only; null for a top-level file or when the plan was not asked for sections. */
  section?: string | null;
  /** The page is archived and was put away by an undo of this person's import: it comes back (unarchived) with this text. */
  revive?: boolean;
}

/**
 * The write path. One Sink is for one person's notes. The importer never reads or writes anything else, and it never asks
 * for an archived page to come back (there is no such flag here).
 * - existing(): every note this import made for the person (key, the hash we wrote, archived?, edited in Nyx since?).
 * - write(): a chunk of creates/updates, all or nothing for the chunk's state. Per item the sink answers 'written',
 *   'stale' (the page moved or is not ours any more: left alone) or 'failed'.
 *   create: created/updated are written on insert only; the sink records `hash`.
 *   update: `aliases` are the file's; the sink writes the UNION of the page's current aliases and ours (unionAliases),
 *   never drops one, and records `hash` with the page version AFTER its own write, so its own write is not an edit.
 */
export interface WriteOp { kind: 'create' | 'update'; note: NoteWrite }
export type Outcome = 'written' | 'stale' | 'failed';
export interface Sink {
  existing(): Promise<ExistingNote[]>;
  write(ops: WriteOp[]): Promise<Outcome[]>;
  close?(): Promise<void>;
}
export const CHUNK = 50;

/** Existing aliases first, then ours; deduped case-insensitively; stable order. */
export function unionAliases(existing: string[], ours: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const a of [...existing, ...ours]) { const f = fold(a); if (f !== '' && !seen.has(f)) { seen.add(f); out.push(a); } }
  return out;
}

/** `duplicate` is never set here: the upload layer sets it on a note whose title another note of the same upload already takes. */
export type Action = 'create' | 'update' | 'unchanged' | 'left_edited' | 'left_archived' | 'left_foreign' | 'duplicate';
export interface PlanItem { allowed: boolean; key: string; action: Action; hash: string; entry: ScanEntry; title: string; aliases: string[]; created: string; updated: string; checkedDate: string | null; reviewBy: string | null; oneLine: string | null; staleAfter: string | null; source: string; sourceDate: string | null; superseded: boolean; section: string | null; pageId: string | null; revive?: boolean }
export interface Link { from: string; to: string }
/** `refused`: notes refused for secrets, with reason codes only (for --list-refused). */
/** Why a file is not a note: `secret` is a refusal, the others are skips. One entry per file, in path order. */
export type RejectWhy = 'secret' | 'bad_path' | 'empty' | 'too_big' | 'not_text' | 'unreadable';
export interface Reject { key: string; why: RejectWhy }
export interface Plan { root: string; now: number; items: PlanItem[]; links: Link[]; counts: Counts; refused: { key: string; reasons: string[] }[]; rejects: Reject[]; unresolved: Map<string, number> }
/** `allow`: page keys (paths) the owner lists; only the secret refusal is skipped for them. */
export interface PlanOptions { now?: number; addFilenameAlias?: boolean; maxFiles?: number; allow?: ReadonlySet<string>; ext?: RegExp; sections?: boolean }

/** A file's folder path as a section: "Projects / Atlas". null at the top level. Shortened to 200 characters. */
export const sectionOf = (key: string): string | null => {
  const dirs = key.split('/').slice(0, -1);
  if (dirs.length === 0) return null;
  const s = dirs.join(' / ');
  return s.length > 200 ? `${[...s].slice(0, 199).join('')}…` : s;
};

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
/** What makes a change: title, the file's own (frontmatter) aliases, body, one line, stale_after, superseded. Not dates, not the file-name alias. */
const contentHash = (title: string, fmAliases: string[], body: string, oneLine: string | null, staleAfter: string | null, superseded: boolean): string =>
  sha(JSON.stringify([title, fmAliases, sha(body), oneLine, staleAfter, superseded]));

/** The page's source label: the header's source plus the path, so the file can always be found. */
const sourceLabel = (source: string | null, key: string): string => { const path = `wiki: ${[...key].slice(0, 300).join('')}`; return source ? `${cutAtWord(source, 120)} (${path})` : path; };

/**
 * The page's review date on insert: the later of (checked day + 180 days) and (import day + 30 days), UTC, so old notes
 * arrive due soon rather than long overdue. null when the checked day is unknown.
 */
export const reviewBy = (checked: string | null, now: number): string | null => {
  if (checked === null) return null;
  const day = 86400000;
  const later = Math.max(Date.parse(`${checked}T00:00:00Z`) + 180 * day, Math.floor(now / day) * day + 30 * day);
  return new Date(later).toISOString().slice(0, 10);
};

export const MAX_KEY_BYTES = 2400; // the provenance index (owner, kind, source_id) cannot hold much more than 2.7 KB; keep room for the wiki name
export const MAX_TEXT_BYTES = 512 * 1024; // keeps the generated search vector under Postgres's 1 MB limit

/**
 * Refuses a page key (the path inside the folder): control characters, too long for the index, any path segment that
 * names credentials (folders too), or secrets in the text of the key itself. Counts why. true = refused.
 * `allowSecret` (the owner listed this path) skips only the secret reasons; `out` collects reason codes (for the refused
 * list) and says whether an allowed secret reason was skipped.
 */
export function checkKey(key: string, counts: Counts, opt: { allowSecret?: boolean; out?: { reasons: string[]; allowed: boolean } } = {}): boolean {
  let refused = false;
  if (/\p{Cc}/u.test(key)) { bump(counts, 'bad_name'); refused = true; }
  if (Buffer.byteLength(key) > MAX_KEY_BYTES) { bump(counts, 'path_too_long'); refused = true; }
  const segments = key.split('/');
  const nameHit = segments.some((seg, i) => secretFileName(seg, i < segments.length - 1));
  const reasons: string[] = nameHit ? ['file_name'] : detectSecrets(key);
  if (reasons.length === 0) return refused;
  // A released path skips the name rule only; a secret in the path itself (it would be the page title and source id) is never let through.
  if (opt.allowSecret && (nameHit ? detectSecrets(key).length === 0 : false)) { if (opt.out) opt.out.allowed = true; return refused; }
  for (const r of reasons) bump(counts, `secret_${r}` as CountKey);
  bump(counts, 'refused_secret');
  opt.out?.reasons.push(...reasons);
  return true;
}

function mergeCounts(into: Counts, from: Counts): void {
  for (const k of Object.keys(from) as (keyof Counts)[]) into[k] += from[k];
}

interface Loaded { allowedUsed: boolean; entry: ScanEntry; parsed: ParsedNote; stem: string; account: boolean; targets: Map<string, number>; embeds: number; headingOnly: number; scratch: Counts }
type LoadResult = { ok: true; note: Loaded } | { ok: false; ref: RefusedRef; reasons?: string[]; why: RejectWhy };

const refusedRef = (key: string, parsed?: ParsedNote): RefusedRef => ({ key, stem: stemOf(key.slice(key.lastIndexOf('/') + 1)), title: parsed?.title, aliases: parsed?.aliases ?? [] });

/** Read one file and decide: refused (with a counted reason) or a parsed note. Never throws on content. */
function loadEntry(root: string, entry: ScanEntry, counts: Counts, now: number, allow?: ReadonlySet<string>): LoadResult {
  const name = basename(entry.abs);
  const allowed = allow?.has(entry.key) ?? false;
  const out = { reasons: [] as string[], allowed: false };
  if (checkKey(entry.key, counts, { allowSecret: allowed, out })) return { ok: false, ref: refusedRef(entry.key), reasons: out.reasons.length ? out.reasons : undefined, why: out.reasons.length ? 'secret' : 'bad_path' };
  const res = readEntry(root, entry);
  if (!res.ok) { bump(counts, res.reason === 'hardlink' ? 'hardlinks' : res.reason); return { ok: false, ref: refusedRef(entry.key), why: res.reason === 'too_big' ? 'too_big' : res.reason === 'binary' || res.reason === 'non_utf8' ? 'not_text' : 'unreadable' }; }
  if (res.raw.text.length === 0) { bump(counts, 'empty'); return { ok: false, ref: refusedRef(entry.key), why: 'empty' }; }
  const scratch = newCounts();
  const parsed = parseNote(res.raw.text, { fileName: name, mtimeMs: res.raw.mtimeMs, birthtimeMs: res.raw.birthtimeMs, now }, scratch);
  const { reasons, entropy } = detectSecretsDetailed(res.raw.text);
  if (reasons.length > 0 && allowed) out.allowed = true;
  else if (reasons.length > 0) {
    bump(counts, 'refused_secret');
    for (const r of reasons) bump(counts, `secret_${r}`);
    if (entropy) bump(counts, entropy === 'url' ? 'high_entropy_url' : 'high_entropy_other');
    return { ok: false, ref: refusedRef(entry.key, parsed), reasons, why: 'secret' };
  }
  if (Buffer.byteLength(parsed.body) > MAX_TEXT_BYTES) { bump(counts, 'text_too_big'); return { ok: false, ref: refusedRef(entry.key, parsed), why: 'too_big' }; }
  const links = extractLinks(parsed.body); // counted later, only for notes that are kept
  return { ok: true, note: { entry, parsed, allowedUsed: out.allowed, stem: stemOf(name), account: accountLike(res.raw.text), targets: links.targets, embeds: links.embeds, headingOnly: links.headingOnly, scratch } };
}

const PEOPLE_DIRS = new Set(['people', 'projects']);

export function buildPlan(rootInput: string, existing: Iterable<ExistingNote>, opts: PlanOptions = {}): Plan {
  const counts = newCounts();
  const now = opts.now ?? Date.now();
  const scan = scanFolder(rootInput, counts, { maxFiles: opts.maxFiles, ext: opts.ext });

  const notes: Loaded[] = [];
  const refused: RefusedRef[] = [];
  const refusedList: { key: string; reasons: string[] }[] = [];
  const rejects: Reject[] = [];
  if (opts.allow) bump(counts, 'allow_entries', opts.allow.size);
  for (const e of scan.files) {
    const r = loadEntry(scan.root, e, counts, now, opts.allow);
    if (r.ok) notes.push(r.note);
    else { refused.push(r.ref); rejects.push({ key: e.key, why: r.why }); if (r.reasons?.length) refusedList.push({ key: e.key, reasons: r.reasons }); }
  }
  for (const n of notes) {
    mergeCounts(counts, n.scratch);
    if (n.account) bump(counts, 'account_like');
    if (n.allowedUsed) bump(counts, 'allowed_by_owner');
    bump(counts, 'embeds', n.embeds);
    bump(counts, 'links_heading_only', n.headingOnly);
    const folders = n.entry.key.split('/').slice(0, -1).map(fold);
    if ((n.parsed.peopleProject || folders.some((f) => PEOPLE_DIRS.has(f))) && n.parsed.aliases.length === 0) bump(counts, 'people_project_no_alias');
  }
  bump(counts, 'notes_importable', notes.length);

  // links: counted by how they would resolve; the body itself is never changed
  const refs: NoteRef[] = notes.map((n) => ({ key: n.entry.key, title: n.parsed.title, aliases: n.parsed.aliases, stem: n.stem }));
  const extra = fileNameAliases(refs, counts, opts.addFilenameAlias ?? ADD_FILENAME_ALIAS);
  const index = new LinkIndex(refs, refused);
  const pairs = new Set<string>();
  const links: Link[] = [];
  const unresolved = new Map<string, number>();
  for (const n of notes) {
    for (const [target, times] of n.targets) {
      bump(counts, 'links_total', times);
      const r = index.resolve(target);
      switch (r.kind) {
        case 'title': bump(counts, 'links_by_title', times); break;
        case 'alias': bump(counts, 'links_by_alias', times); break;
        case 'filename': bump(counts, 'links_by_filename', times); break;
        case 'path': bump(counts, 'links_by_path', times); break;
        case 'ambiguous': bump(counts, 'links_ambiguous', times); break;
        case 'refused': bump(counts, 'links_to_refused', times); break;
        case 'unresolved': bump(counts, 'links_unresolved', times); unresolved.set(target, (unresolved.get(target) ?? 0) + times); break;
      }
      if ('to' in r && !pairs.has(`${n.entry.key}\0${r.to}`)) { pairs.add(`${n.entry.key}\0${r.to}`); links.push({ from: n.entry.key, to: r.to }); }
    }
  }
  links.sort((a, b) => cmp(a.from, b.from) || cmp(a.to, b.to));
  bump(counts, 'link_pairs', links.length);

  // plan against what the sink says it already holds
  const have = new Map<string, ExistingNote>();
  for (const e of existing) have.set(e.key, e);
  const items: PlanItem[] = [];
  for (const n of notes) {
    const add = extra.get(n.entry.key);
    const aliases = add === undefined ? n.parsed.aliases : [...n.parsed.aliases, add];
    const hash = contentHash(n.parsed.title, n.parsed.aliases, n.parsed.body, n.parsed.oneLine, n.parsed.staleAfter, n.parsed.superseded);
    const ex = have.get(n.entry.key);
    let action: Action;
    if (!ex) action = 'create';
    else if (ex.foreign) action = 'left_foreign';
    else if (ex.archived && !(ex.revivable && !n.parsed.superseded)) action = 'left_archived';
    else if (ex.revivable && ex.archived) action = 'update'; // brought back (see Sink: revive)
    else if (ex.hash === hash) action = 'unchanged';
    else if (ex.editedInNyx) action = 'left_edited';
    else action = 'update';
    bump(counts, action === 'left_foreign' ? 'left_foreign_wiki' : action);
    items.push({ allowed: opts.allow?.has(n.entry.key) ?? false, key: n.entry.key, action, hash, entry: n.entry, title: n.parsed.title, aliases, created: n.parsed.created, updated: n.parsed.updated, checkedDate: n.parsed.checkedDate, reviewBy: n.parsed.staleAfter ?? reviewBy(n.parsed.checkedDate, now),
      oneLine: n.parsed.oneLine, staleAfter: n.parsed.staleAfter, source: sourceLabel(n.parsed.source, n.entry.key), sourceDate: n.parsed.sourceDate, superseded: n.parsed.superseded,
      section: opts.sections ? sectionOf(n.entry.key) : null, pageId: ex?.pageId ?? null, revive: ex?.archived === true && ex.revivable === true && action === 'update' });
    if (n.parsed.superseded && action === 'create') bump(counts, 'archive_on_insert');
    if (n.parsed.superseded && action === 'update') bump(counts, 'archive_on_update');
    if (!n.parsed.superseded && action === 'left_archived') bump(counts, 'archived_not_superseded');
  }
  // "gone" = not in the folder any more (may include renames). A file that is still there but refused is not gone.
  const present = new Set(scan.files.map((f) => f.key));
  for (const k of have.keys()) if (!present.has(k)) bump(counts, 'gone');
  return { root: scan.root, now: opts.now ?? now, items, links, counts, refused: refusedList, rejects, unresolved };
}

/**
 * Writes the create/update items through the sink in chunks. Each file is read again first and must still hash to what
 * was planned; if it changed (or became refusable) in between, it is skipped and counted. A failing write is counted
 * and the rest go on; error text is never kept. Adds to plan.counts.
 */
export async function applyPlan(plan: Plan, sink: Sink): Promise<void> {
  const c = plan.counts;
  let chunk: WriteOp[] = [];
  const flush = async (): Promise<void> => {
    if (chunk.length === 0) return;
    const ops = chunk;
    chunk = [];
    let outcomes: Outcome[];
    try { outcomes = await sink.write(ops); } catch { outcomes = []; }
    if (outcomes.length !== ops.length) outcomes = ops.map(() => 'failed' as Outcome);
    for (const o of outcomes) bump(c, o === 'written' ? 'written' : o === 'stale' ? 'changed_since_plan' : 'failed');
  };
  for (const item of plan.items) {
    if (item.action !== 'create' && item.action !== 'update') continue;
    const res = readEntry(plan.root, item.entry);
    if (!res.ok || (!item.allowed && detectSecrets(res.raw.text).length > 0)) { bump(c, 'changed_since_plan'); continue; }
    const p = parseNote(res.raw.text, { fileName: basename(item.entry.abs), mtimeMs: res.raw.mtimeMs, birthtimeMs: res.raw.birthtimeMs, now: plan.now }, newCounts());
    if (contentHash(p.title, p.aliases, p.body, p.oneLine, p.staleAfter, p.superseded) !== item.hash) { bump(c, 'changed_since_plan'); continue; }
    chunk.push({ kind: item.action, note: { key: item.key, title: item.title, aliases: item.aliases, created: item.created, updated: item.updated, checkedDate: item.checkedDate, reviewBy: item.reviewBy,
      oneLine: item.oneLine, staleAfter: item.staleAfter, source: item.source, sourceDate: item.sourceDate, superseded: item.superseded, body: p.body, hash: item.hash, ...(item.section ? { section: item.section } : {}), ...(item.revive ? { revive: true } : {}) } });
    if (chunk.length >= CHUNK) await flush();
  }
  await flush();
}

/** Dry run (apply = false) or real run. Returns the plan with final counts. */
export async function runImport(root: string, sink: Sink | null, opts: PlanOptions & { apply?: boolean; onPlan?: (plan: Plan) => void } = {}): Promise<Plan> {
  const existing = sink ? await sink.existing() : [];
  const plan = buildPlan(root, existing, opts);
  opts.onPlan?.(plan);
  if (opts.apply) {
    if (!sink) throw new Error('no_sink');
    await applyPlan(plan, sink);
  }
  return plan;
}

// ---------------------------------------------------------------- off the main thread
const MAX_PLANS = 2;
let running = 0;
const waiting: (() => void)[] = [];
/** For tests: plans running now, and waiting for a slot. */
export const planSlots = () => ({ running, waiting: waiting.length });
/**
 * Runs one of the worker files with this data, at most two at a time. The answer is whatever the worker posts as `result`; a failure is an ImportError carrying a code.
 * `onPartial` gets what the worker posts as `partial` on the way (the answer so far, so a failed run can say how far it got).
 */
async function inWorker<T>(file: string, data: unknown, onPartial?: (p: unknown) => void): Promise<T> {
  // A slot is handed straight to the next waiter (running stays as it is), so a newcomer can never slip in between and make three.
  if (running >= MAX_PLANS) await new Promise<void>((r) => waiting.push(r)); else running++;
  try {
    return await new Promise<T>((resolve, reject) => {
      // A note set that needs more than this much memory stops the worker, not the server.
      const w = new Worker(new URL(file, import.meta.url), { workerData: data, resourceLimits: { maxOldGenerationSizeMb: (data as { limitMb?: number }).limitMb ?? 1536 } });
      let done = false;
      w.on('message', (m: { ok: true; result: T } | { ok: false; code: string } | { partial: unknown }) => {
        if ('partial' in m) { onPartial?.(m.partial); return; }
        done = true; if (m.ok) resolve(m.result); else reject(new ImportError(m.code));
      });
      w.once('error', () => { if (!done) { done = true; reject(new ImportError('plan_failed')); } });
      w.once('exit', () => { if (!done) { done = true; reject(new ImportError('plan_failed')); } });
    });
  } finally {
    const next = waiting.shift();
    if (next) next(); else running--;
  }
}

/** buildPlan in a worker thread (each plan holds the notes of one upload in memory). Same answer as buildPlan. */
export const buildPlanOffThread = (root: string, existing: ExistingNote[], opts: PlanOptions = {}): Promise<Plan> => inWorker<Plan>('./plan-worker.ts', { root, existing, opts });

/** What blanking one refused note came to: where the secrets were (words only) and whether a blanked copy was written. */
export interface BlankReport { key: string; found: { line: number | null; kind: string }[]; blanked: boolean }
export interface BlankOptions { budgetMs?: number; totalMs?: number; limitMb?: number; maxChecks?: number }
/**
 * For each refused note: write a blanked copy under `blankedRoot` when the secrets can be taken out, and ALWAYS delete the original from `root`, so no
 * refused text stays on disk. Off the main thread: finding the places can take a while. The whole upload shares one time budget (`totalMs`); a note
 * after it runs out is simply not blanked.
 * A failure belongs to the note it happened in: if the worker dies, that note (the first one without an answer) is reported as not blanked, its original and
 * any copy are removed, and a new worker carries on with the rest.
 */
export async function blankOffThread(root: string, blankedRoot: string, keys: string[], opt: BlankOptions = {}): Promise<BlankReport[]> {
  const deadlineAt = Date.now() + (opt.totalMs ?? 30_000);
  const reports: BlankReport[] = [];
  let todo = keys;
  while (todo.length) {
    const got: BlankReport[] = [];
    try {
      const all = await inWorker<BlankReport[]>('./blank-worker.ts', { root, blankedRoot, keys: todo, budgetMs: opt.budgetMs, deadlineAt, limitMb: opt.limitMb, maxChecks: opt.maxChecks }, (p) => got.push(p as BlankReport));
      reports.push(...all); break;
    } catch {
      reports.push(...got);
      const culprit = todo[got.length];
      if (culprit !== undefined) {
        reports.push({ key: culprit, found: [{ line: null, kind: STILL_SECRET }], blanked: false });
        for (const f of [join(root, culprit), join(blankedRoot, culprit)]) try { fs.rmSync(f, { force: true }); } catch { /* not there */ }
      }
      todo = todo.slice(got.length + 1);
    }
  }
  return reports;
}
