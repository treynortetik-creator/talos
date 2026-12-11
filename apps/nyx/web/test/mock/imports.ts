// The import routes of the core, as far as the web app talks to them (test/mock/core.ts hands them over): the upload, the run, its items, release, commit, cancel, and the three
// the core is still building (the list of mine, the places an import may go to, and undo), with the exact shapes of the contract. Invented names only.
// Which way it goes is set with the state's `imports` string: flags separated by commas, `name` or `name=value`:
//   places=three|missing   the places (Mine alone is the default); `missing` is a core that has no such route yet (404)
//   list=missing|fail      the list of mine; waiting=N starts N previewed imports
//   run=full|small|nothing|allsame|heldonly what an upload comes out as (full: every block of the check screen)
//   up=<code>              the upload is refused with that code (see UP below); answered at once, the rest of the body unread, as the real core does
//   stall                  the upload is not read until /__import-release (the browser's progress stops part way); hold reads it all, then waits to answer
//   commit=ok|slow:N|expired|moved|fail|drop   drop: the run is committing and the answer never arrives (the connection is dropped); polls=N reads then say done    slow:N answers `committing` and keeps saying so for N reads
//   undo=ok|too_late|not_done|busy|fail|partial   noundo leaves `undo_until` out; partial: an undo that stopped partway (40 of all), to be finished
//   recent=two             done imports for the list on the first screen: Undo open, an undo not finished, and two that are listed by the core but have neither (past 24 hours, undone)
//   undofinish=busy        finishing a partial undo answers 503 busy
//   cancel=fail|not_cancellable   release=fail
// /__imports lists what the core saw (uploads, writes); /__import-release lets a stalled or held upload go on.
import type http from 'node:http';
import { PATHS } from '../../src/lib/server/paths.ts';
import { COMPANY_ID, TEAM_ID } from './fixtures.ts';

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Json = (status: number, body: unknown, headers?: Record<string, string>) => void;

const UP: Record<string, [number, string]> = {
  too_large: [413, 'too_large'], too_many_files: [413, 'too_many_files'], zip_bomb: [422, 'zip_bomb'], bad_zip: [422, 'bad_zip'], unreadable_upload: [422, 'unreadable_upload'],
  upload_stalled: [408, 'upload_stalled'], upload_too_slow: [408, 'upload_too_slow'], too_many_imports: [429, 'too_many_imports'], too_much_staged: [429, 'too_much_staged'],
  busy: [503, 'busy'], check_timeout: [504, 'check_timeout'], not_yours: [403, 'not_yours'], unsupported: [415, 'unsupported_media_type'], server_error: [500, 'server_error'], bad_origin: [403, 'bad_origin'],
};
export const STILL = 'still looks secret after blanking';
const IN_NAME = 'secret in the file name';
/** Refused for its file name only: nothing in the text is blanked, and it can be released. */
/** No blanked copy could be made (not UTF-8, the worker failed, or it ran out of time): it cannot be released. */
const UNREAD = "couldn't be read to blank";
const NAME = 'file name that says it holds secrets';

let flags: Record<string, string> = {};
let runs = new Map<string, J>();
/** Items by run id (the check's own list). */
let items = new Map<string, J[]>();
/** How many more reads of a committing run still say committing. */
let slow = new Map<string, number>();
let undone = new Set<string>();
let uploads: J[] = [];
let writes: J[] = [];
let seq = 0;
let letGo: (() => void) | null = null;
let gate: Promise<void> | null = null;

export const parseFlags = (s: string | undefined): Record<string, string> =>
  Object.fromEntries((s ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.indexOf('='); return i < 0 ? [x, ''] : [x.slice(0, i), x.slice(i + 1)]; }));

const uuid = (n: number): string => `1a2b3c4d-5e6f-4a7b-8c9d-${String(n).padStart(12, '0')}`;
const hoursFromNow = (h: number): string => new Date(Date.now() + h * 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z');
const MAIN_PLACES: J[] = [{ kind: 'mine', id: null, name: 'Mine' }, { kind: 'team', id: TEAM_ID, name: 'Atlas' }, { kind: 'company', id: COMPANY_ID, name: 'Example Co' }];

/** The place of an upload's `place` part. */
const placeOf = (v: string): J | null => (v === 'mine' || v === '' ? MAIN_PLACES[0]! : v === 'company' ? MAIN_PLACES[2]! : v === `team:${TEAM_ID}` ? MAIN_PLACES[1]! : null);

type Kind = 'full' | 'small' | 'nothing' | 'allsame' | 'heldonly';
interface Spot { line: number | null; kind: string }
const item = (path: string, title: string | null, action: string, reason: string | null = null, section: string | null = null, secret?: Spot[]): J => ({ path, title, action, reason, section, page_id: null, ...(secret ? { secret } : {}) });

function itemsFor(kind: Kind): J[] {
  if (kind === 'small') return [item('Home.md', 'Home', 'new'), item('Plan.md', 'Plan', 'new', null, 'Projects'), item('Budget.md', 'Budget', 'new', null, 'Projects')];
  if (kind === 'allsame') return [item('A.md', 'A', 'same'), item('B.md', 'B', 'same'), item('C.md', 'C', 'same')];
  if (kind === 'heldonly') return [item('Wifi.md', null, 'refused', 'secret', null, [{ line: 4, kind: 'API key' }])];
  if (kind === 'nothing') return [item('.obsidian/app.json', null, 'skipped', 'hidden'), item('img/pic.png', null, 'skipped', 'not_a_note')];
  const out: J[] = [];
  const num = (n: number): string => String(n).padStart(3, '0');
  for (let n = 1; n <= 120; n += 1) {
    const section = n <= 40 ? 'Projects / Atlas' : n <= 70 ? 'Glaze' : null;
    const path = `${section ? `${section.replace(' / ', '/')}/` : ''}Note ${num(n)}.md`;
    // two notes share a title with an earlier one: both come in, and the later one says so
    const shared = n === 119 || n === 120;
    out.push(item(path, shared ? `Note ${num(n - 100)}` : `Note ${num(n)}`, 'new', shared ? 'same_title' : null, section));
  }
  for (let n = 1; n <= 15; n += 1) out.push(item(`Old/Changed ${num(n)}.md`, `Changed ${num(n)}`, 'changed', null, 'Old'));
  for (let n = 1; n <= 7; n += 1) out.push(item(`Old/Same ${num(n)}.md`, `Same ${num(n)}`, 'same', null, 'Old'));
  out.push(item('.obsidian/app.json', null, 'skipped', 'hidden'), item('.obsidian/workspace.json', null, 'skipped', 'hidden'), item('__MACOSX/._Home.md', null, 'skipped', 'hidden'));
  out.push(item('video/tour.md', null, 'skipped', 'too_big'), item('video/talk.md', null, 'skipped', 'too_big'), item('img/pic.png', null, 'skipped', 'not_a_note'));
  out.push(item('Note 001 copy.md', null, 'duplicate', 'same_path'));
  out.push(
    item('Wifi.md', null, 'refused', 'secret', null, [{ line: 4, kind: 'API key' }, ...Array.from({ length: 191 }, (_, i) => ({ line: 9 + i, kind: 'password line' }))]),
    item('Keys.md', null, 'refused', 'secret', null, [{ line: 3, kind: 'private key block' }]),
    item('Passwords.md', null, 'refused', 'secret', null, [{ line: null, kind: NAME }]),
    item('Deploy sk-….md', null, 'refused', 'secret', null, [{ line: null, kind: IN_NAME }]),
    item('Latin1.md', null, 'refused', 'secret', null, [{ line: null, kind: UNREAD }]),
    item('Stuck.md', null, 'refused', 'secret', null, [{ line: null, kind: STILL }]),
  );
  return out;
}

/** The run's own counts, reasons and sections, worked out from its items (the real core's `summarize`). */
function summary(list: J[], links: J): J {
  const n = (a: string): number => list.filter((i) => i.action === a).length;
  const reasons = new Map<string, number>();
  for (const i of list) if (i.reason) reasons.set(i.reason, (reasons.get(i.reason) ?? 0) + 1);
  const sections = new Map<string, number>();
  for (const i of list) if (i.section && ['new', 'changed', 'same'].includes(i.action)) sections.set(i.section, (sections.get(i.section) ?? 0) + 1);
  return {
    counts: { files: list.length, new: n('new'), changed: n('changed'), same: n('same'), duplicate: n('duplicate'), skipped: n('skipped'), refused: n('refused') },
    reasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1)),
    sections: [...sections].map(([name, count]) => ({ name, count })).sort((a, b) => (a.name < b.name ? -1 : 1)),
    links,
  };
}
const LINKS: Record<Kind, J> = { full: { total: 310, resolved: 298, unresolved: 9, ambiguous: 3 }, small: { total: 2, resolved: 2, unresolved: 0, ambiguous: 0 }, nothing: { total: 0, resolved: 0, unresolved: 0, ambiguous: 0 }, allsame: { total: 0, resolved: 0, unresolved: 0, ambiguous: 0 }, heldonly: { total: 0, resolved: 0, unresolved: 0, ambiguous: 0 } };

function make(place: J, kind: Kind, hoursOld = 0): J {
  const id = uuid(++seq);
  const list = itemsFor(kind);
  items.set(id, list);
  const r = { id, state: 'previewed', place, created_at: hoursFromNow(-hoursOld), expires_at: hoursFromNow(24 - hoursOld), ...summary(list, LINKS[kind]), result: null, kind };
  runs.set(id, r);
  return r;
}
const publicRun = (r: J): J => {
  const { kind: _kind, undo_until, committed_at, undone_at, undo, ...rest } = r; // eslint-disable-line @typescript-eslint/no-unused-vars
  if (flags.noundo !== undefined || r.state !== 'done') return { ...rest };
  // as the core: undo_until is null once an undo has started (finish it instead) or it is undone; `undo` is null until one starts
  return { ...rest, committed_at, undo_until: undo_until ?? null, undone_at: undone_at ?? null, undo: undo ?? null };
};

export function resetImports(spec: string | undefined): void {
  flags = parseFlags(spec);
  runs = new Map();
  items = new Map();
  slow = new Map();
  undone = new Set();
  uploads = [];
  writes = [];
  seq = 0;
  letGo?.();
  letGo = null;
  gate = null;
  for (let n = 0; n < Number(flags.waiting ?? 0); n += 1) make(n % 2 === 0 ? MAIN_PLACES[0]! : MAIN_PLACES[1]!, 'small', 3 + n);
  // recent=two: as the core lists the done ones, newest first: Undo open, an undo started and not finished, one past its 24 hours (undo_until null), one undone
  if (flags.recent === 'two') {
    const total = 3;
    const set = (ago: number, over: J): void => void Object.assign(doneRun(make(MAIN_PLACES[0]!, 'small')), { committed_at: hoursFromNow(-ago), undo_until: null }, over);
    set(30, {});
    set(21, { undone_at: hoursFromNow(-1), undo: { started_at: hoursFromNow(-1), done: total, total, finished: true } });
    set(20, { undo: { started_at: hoursFromNow(-2), done: 1, total, finished: false } });
    set(2, { undo_until: hoursFromNow(22) });
  }
}
export const setImportFlags = (spec: string): void => {
  flags = parseFlags(spec);
};

/** Pieces of a multipart body: the names and file names are all that is kept, the bytes are counted and dropped (a body may be 100 MB). */
function scan(req: http.IncomingMessage): Promise<{ parts: { name: string; filename: string | null }[]; place: string | null; bytes: number }> {
  return new Promise((ok) => {
    const parts: { name: string; filename: string | null }[] = [];
    let place: string | null = null;
    let tail = '';
    let bytes = 0;
    let first = true;
    req.on('data', (c: Buffer) => {
      bytes += c.length;
      const text = tail + c.toString('latin1');
      for (const m of text.matchAll(/content-disposition: form-data; name="([^"]*)"(?:; filename="([^"]*)")?/gi)) {
        // a header wholly inside what was kept from the last chunk was seen then
        if ((m.index ?? 0) + m[0].length <= tail.length) continue;
        parts.push({ name: m[1]!, filename: m[2] === undefined ? null : Buffer.from(m[2], 'latin1').toString('utf8') });
      }
      if (first) {
        place = /name="place"\r\n\r\n([^\r]*)\r\n/.exec(text)?.[1] ?? null;
        first = false;
      }
      tail = text.slice(-400);
    });
    req.on('end', () => ok({ parts, place, bytes }));
    req.on('error', () => ok({ parts, place, bytes }));
    req.on('close', () => ok({ parts, place, bytes }));
  });
}

/** Runs a send and says the request was handled. */
const end = (send: () => void): true => {
  send();
  return true;
};
const err = (json: Json, status: number, code: string, more: J = {}, headers: Record<string, string> = {}) => json(status, { error: { code, message: 'secret detail', ...more } }, headers);

export interface Ctx {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  json: Json;
  origin: string | null;
  PUBLIC: string;
  readBody: () => Promise<string>;
}

const pageOfItems = (list: J[], q: URLSearchParams, id: string): { status: number; body: unknown } => {
  const action = q.get('action');
  if (action !== null && !['new', 'changed', 'same', 'duplicate', 'skipped', 'refused'].includes(action)) return { status: 400, body: { error: { code: 'bad_request', message: 'x' } } };
  const limit = q.get('limit') === null ? 100 : Number(q.get('limit'));
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) return { status: 400, body: { error: { code: 'bad_request', message: 'x' } } };
  const rows = list.filter((i) => action === null || i.action === action).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  let offset = 0;
  const cur = q.get('cursor');
  if (cur) {
    try {
      const d = JSON.parse(Buffer.from(cur, 'base64url').toString('utf8')) as J;
      if (d.h !== `${id}|${action}|${limit}` || !Number.isSafeInteger(d.o) || d.o < 0) throw new Error('bad');
      offset = d.o as number;
    } catch {
      return { status: 400, body: { error: { code: 'bad_request', message: 'That cursor is not valid.' } } };
    }
  }
  const more = offset + limit < rows.length;
  return { status: 200, body: { items: rows.slice(offset, offset + limit).map(({ page_id, ...r }) => ({ ...r, page_id })), next_cursor: more ? Buffer.from(JSON.stringify({ h: `${id}|${action}|${limit}`, o: offset + limit })).toString('base64url') : null } };
};

function doneRun(r: J): J {
  const c = r.counts;
  r.state = 'done';
  r.result = { created: c.new, updated: c.changed, unchanged: c.same, skipped: c.skipped, refused: c.refused, archived_left_alone: 0, links_resolved: r.links.resolved, links_unresolved: r.links.unresolved };
  r.committed_at = hoursFromNow(0);
  r.undo_until = hoursFromNow(24);
  // an undo that was started and stopped partway (the worker was interrupted): there is no fresh undo, only finishing this one
  if (flags.undo === 'partial') {
    r.undo = { started_at: hoursFromNow(0), done: 40, total: c.new + c.changed, finished: false };
    r.undo_until = null;
  }
  return r;
}

/** The test routes: what the core saw, and letting a stalled upload go on. */
export function testRoute(ctx: Pick<Ctx, 'pathname' | 'method' | 'json' | 'req'>): boolean {
  if (ctx.pathname === '/__imports') {
    ctx.json(200, { uploads, writes, runs: [...runs.values()].map((r) => ({ id: r.id, state: r.state })) });
    return true;
  }
  // another tab, or time, moves a run on: failed, expired, cancelled or done
  if (ctx.pathname === '/__import-state' && ctx.method === 'POST') {
    const q = new URL(ctx.req.url ?? '/', 'http://x').searchParams;
    const r = runs.get(q.get('id') ?? '');
    const to = q.get('state') ?? '';
    if (!r) return end(() => ctx.json(404, { error: 'no such import' }));
    if (to === 'done') doneRun(r);
    else r.state = to;
    ctx.json(200, { id: r.id, state: r.state });
    return true;
  }
  if (ctx.pathname === '/__import-release' && ctx.method === 'POST') {
    letGo?.();
    ctx.json(200, { released: true });
    return true;
  }
  return false;
}

/** The import routes. Returns false for a path that is not one of them. The session was already checked. */
export async function importsHandle(ctx: Ctx): Promise<boolean> {
  const { method, pathname, searchParams, req, json, origin, PUBLIC } = ctx;
  if (!(pathname === PATHS.imports || pathname.startsWith(`${PATHS.imports}/`))) return false;
  const writeOk = (): boolean => {
    if (origin !== PUBLIC) {
      err(json, 403, 'bad_origin');
      return false;
    }
    return true;
  };
  if (pathname === PATHS.importPlaces && method === 'GET') {
    if (flags.places === 'missing') return end(() => err(json, 404, 'not_found'));
    return end(() => json(200, { places: flags.places === 'three' ? MAIN_PLACES : [MAIN_PLACES[0]] }));
  }
  if (pathname === PATHS.imports && method === 'GET') {
    if (flags.list === 'missing') return end(() => err(json, 404, 'not_found'));
    if (flags.list === 'fail') return end(() => err(json, 500, 'server_error'));
    const want = searchParams.get('state');
    if (want !== null && !['previewed', 'committing', 'done', 'failed', 'expired', 'cancelled'].includes(want)) return end(() => err(json, 422, 'validation_failed', { fields: [{ field: 'state', code: 'bad_format', message: 'x' }] }));
    const list = [...runs.values()].filter((r) => want === null || r.state === want).reverse();
    return end(() => json(200, { imports: list.map(publicRun) }));
  }
  if (pathname === PATHS.imports && method === 'POST') {
    if (!writeOk()) return true;
    await upload(ctx);
    return true;
  }
  const m = /^\/api\/imports\/([^/]+)(?:\/(items|commit|release|undo))?$/.exec(pathname);
  if (!m) return end(() => err(json, 404, 'not_found'));
  const r = runs.get(decodeURIComponent(m[1]!));
  const sub = m[2];
  if (!r) return end(() => err(json, 404, 'not_found'));
  const list = items.get(r.id)!;
  if (method === 'GET' && !sub) {
    // a commit that is still being written: the run says so for as many reads as the test set
    if (r.state === 'committing') {
      const left = slow.get(r.id) ?? 0;
      if (left > 0) slow.set(r.id, left - 1);
      else doneRun(r);
    }
    return end(() => json(200, { import: publicRun(r) }));
  }
  if (method === 'GET' && sub === 'items') {
    const a = pageOfItems(list, searchParams, r.id);
    return end(() => json(a.status, a.body));
  }
  if (method === 'DELETE' && !sub) {
    if (!writeOk()) return true;
    writes.push({ do: 'cancel', id: r.id });
    if (flags.cancel === 'fail') return end(() => err(json, 500, 'server_error'));
    if (flags.cancel === 'not_cancellable' || r.state === 'done' || r.state === 'committing') return end(() => err(json, 409, 'not_cancellable'));
    if (r.state === 'previewed' || r.state === 'failed') r.state = 'cancelled';
    return end(() => json(200, { import: publicRun(r) }));
  }
  if (method === 'POST' && sub === 'commit') {
    if (!writeOk()) return true;
    writes.push({ do: 'commit', id: r.id });
    const how = flags.commit ?? 'ok';
    if (how === 'fail') return end(() => err(json, 500, 'server_error'));
    // the answer never comes (a commit longer than the web app waits): the run is committing, and the connection is dropped
    if (how === 'drop') {
      if (r.state === 'previewed') slow.set(r.id, Number(flags.polls ?? 2));
      r.state = 'committing';
      return end(() => req.socket.destroy());
    }
    if (how === 'expired') {
      r.state = 'expired';
      return end(() => err(json, 409, 'expired'));
    }
    if (how === 'moved') {
      doneRun(r);
      return end(() => err(json, 409, 'not_previewed'));
    }
    if (r.state === 'done') return end(() => json(200, { import: publicRun(r) }));
    if (r.state !== 'previewed' && r.state !== 'committing') return end(() => err(json, 409, 'not_previewed'));
    if (how.startsWith('slow:')) {
      if (r.state === 'previewed') slow.set(r.id, Number(how.slice(5)));
      r.state = 'committing';
      return end(() => json(200, { import: publicRun(r) }));
    }
    doneRun(r);
    return end(() => json(200, { import: publicRun(r) }));
  }
  if (method === 'POST' && sub === 'release') {
    if (!writeOk()) return true;
    let body: J = {};
    try {
      body = JSON.parse(await ctx.readBody()) as J;
    } catch {
      return end(() => err(json, 400, 'bad_request'));
    }
    writes.push({ do: 'release', id: r.id, paths: body.paths });
    if (flags.release === 'fail') return end(() => err(json, 500, 'server_error'));
    if (!Array.isArray(body.paths) || !body.paths.length || body.paths.some((p: unknown) => typeof p !== 'string')) return end(() => err(json, 422, 'validation_failed', { fields: [{ field: 'paths', code: 'bad_format', message: 'x' }] }));
    if (r.state !== 'previewed') return end(() => err(json, 409, 'not_previewed'));
    const bad: string[] = [];
    const todo: J[] = [];
    for (const p of new Set<string>(body.paths)) {
      const it = list.find((i) => i.path === p);
      if (it?.reason === 'secret_blanked') continue;
      const spots: Spot[] = it?.secret ?? [];
      if (!it || it.action !== 'refused' || spots.some((s) => s.kind === STILL || s.kind === IN_NAME || s.kind === UNREAD)) bad.push(p);
      else todo.push(it);
    }
    if (bad.length) return end(() => err(json, 422, 'cannot_release', { paths: bad }));
    for (const it of todo) {
      // released: it joins the notes, and keeps where its secrets were (a blanked copy comes in)
      it.action = 'new';
      it.reason = 'secret_blanked';
      it.title = it.path.replace(/\.md$/, '');
    }
    Object.assign(r, summary(list, r.links));
    return end(() => json(200, { import: publicRun(r) }));
  }
  if (method === 'POST' && sub === 'undo') {
    if (!writeOk()) return true;
    writes.push({ do: 'undo', id: r.id });
    const how = flags.undo === 'partial' ? (flags.undofinish ?? 'ok') : (flags.undo ?? 'ok');
    if (how === 'fail') return end(() => err(json, 500, 'server_error'));
    if (how === 'busy') return end(() => err(json, 503, 'busy', {}, { 'retry-after': '30' }));
    if (how === 'too_late' || how === 'not_done') return end(() => err(json, 409, how));
    if (r.state !== 'done') return end(() => err(json, 409, 'not_done'));
    // a second undo is the stored result again, flagged: not an error
    const again = undone.has(r.id);
    undone.add(r.id);
    r.undo_until = null;
    r.undone_at = r.undone_at ?? hoursFromNow(0);
    const total = r.counts.new + r.counts.changed;
    r.undo = { started_at: r.undo?.started_at ?? hoursFromNow(0), done: total, total, finished: true };
    return end(() => json(200, { import: publicRun(r), undo: { archived: r.counts.new, restored: r.counts.changed, kept_edited: 3, kept_ids: [uuid(900), uuid(901), uuid(902)] }, words: '3 pages kept because they were edited after the import', ...(again ? { already_undone: true } : {}) }));
  }
  return end(() => err(json, 405, 'method_not_allowed'));
}

async function upload(ctx: Ctx): Promise<void> {
  const { req, res, json } = ctx;
  const type = String(req.headers['content-type'] ?? '');
  const record: J = { origin: ctx.origin, contentType: type.replace(/boundary=.*/, 'boundary=…'), contentLength: req.headers['content-length'] ?? null, cookieNames: String(req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=')[0]), parts: [], place: null, bytes: 0, answered: null };
  uploads.push(record);
  const up = flags.up;
  // refused at once, with the rest of the body unread, and the connection hung up after the answer (as the real core does for an early answer)
  const early = (status: number, code: string, headers: Record<string, string> = {}): void => {
    record.answered = status;
    // A small body is simply read and dropped. A large one is answered while it is still arriving, and the connection is closed after the answer, as the real core does
    // (the rest is not read): on some systems the reset that follows takes the answer with it, and then the web app can only say that nothing was saved.
    if (Number(req.headers['content-length'] ?? 0) < 1_000_000) req.resume();
    else if (!req.complete) {
      headers.connection = 'close';
      res.once('finish', () => req.socket.destroy());
    }
    err(json, status, code, {}, headers);
  };
  if (!/^multipart\/form-data;/i.test(type)) return early(415, 'unsupported_media_type');
  if (up && UP[up]) return early(UP[up]![0], UP[up]![1], up === 'busy' ? { 'retry-after': '30' } : {});
  if (flags.stall !== undefined) {
    gate = new Promise<void>((ok) => { letGo = ok; });
    req.pause();
    await gate;
    req.resume();
  }
  const got = await scan(req);
  Object.assign(record, got);
  if (flags.hold !== undefined) {
    gate = new Promise<void>((ok) => { letGo = ok; });
    await gate;
  }
  const place = placeOf(got.place ?? 'mine');
  if (!place) { record.answered = 422; return err(json, 422, 'validation_failed', { fields: [{ field: 'place', code: 'bad_format', message: 'x' }] }); }
  if (place.kind !== 'mine' && flags.places !== 'three') { record.answered = 403; return err(json, 403, 'not_yours'); }
  const hasZip = got.parts.some((p) => p.name === 'zip');
  if (hasZip && got.parts.some((p) => p.filename?.includes('broken'))) { record.answered = 422; return err(json, 422, 'bad_zip'); }
  const kind = (flags.run ?? 'full') as Kind;
  const r = make(place, kind);
  record.answered = 201;
  json(201, { import: publicRun(r) });
}
