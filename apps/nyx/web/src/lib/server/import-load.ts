// The import screens' loads and actions. Every call to the core is made here, on the server, with the session's one cookie and (for a write) the browser's own Origin:
// the browser's only direct call is the upload itself (import-upload.ts). What the core says in words is never kept: only its codes are read.
import { error, fail, redirect } from '@sveltejs/kit';
import { FLASH_NAME, flashImportCancelled, readFlash } from '../flash.ts';
import { isImportErrorCode, isImportId, readShow, type Show } from '../import.ts';
import type { ImportErrorCode } from '../words-import.ts';
import { CoreError } from './core.ts';
import { checked, coreFor, failWith, requireSession } from './load.ts';
import { PATHS } from './paths.ts';
import type { ImportItem, ImportPlace, ImportRun } from './types-import.ts';
import { parseImportItems, parseImportPlaces, parseImportRun, parseImportRuns, parseImportUndo } from './validate-import.ts';

type Core = ReturnType<typeof coreFor>;
type Base = Parameters<typeof requireSession>[0] & { request: Request; cookies: { get(n: string): string | undefined; delete(n: string, o: { path: string }): void; set(n: string, v: string, o: Record<string, unknown>): void } };
type ChooseEvent = Base & { parent: () => Promise<{ shell: { zone: string } }> };
type RunEvent = ChooseEvent & { params: { id?: string }; depends: (key: string) => void };
type ActEvent = Base & { params: { id?: string } };

/** The notes listed at a time: 50, then the core's cursor. */
export const PAGE_ROWS = 50;
/** The held-back files are read all at once (the core's most). */
const HELD_ROWS = 500;
const CURSOR = /^[A-Za-z0-9_-]{1,2000}$/;
const MINE: ImportPlace = { kind: 'mine', id: null, name: 'Mine' };

/** A route the core has not built yet (404) is not an error here: Mine alone, and none waiting. */
const notYet = (e: unknown): boolean => e instanceof CoreError && e.kind === 'not_found';
const code = (e: CoreError): string | null => {
  const c = (e.body as { error?: { code?: unknown } } | undefined)?.error?.code;
  return typeof c === 'string' ? c : null;
};

export async function loadChoose(event: ChooseEvent) {
  const session = requireSession(event);
  const core = coreFor(session);
  const { shell } = await event.parent();
  let places: ImportPlace[] = [MINE];
  try {
    const raw = await core.get(PATHS.importPlaces);
    places = checked(() => parseImportPlaces(raw));
    if (places.length === 0) places = [MINE];
  } catch (e) {
    if (!notYet(e)) failWith(e, event);
  }
  let waiting: ImportRun[] = [];
  let waitingFailed = false;
  try {
    const raw = await core.get(PATHS.importRuns('previewed'));
    waiting = checked(() => parseImportRuns(raw)).filter((r) => r.state === 'previewed');
  } catch (e) {
    if (e instanceof CoreError && e.kind === 'signed_out') failWith(e, event);
    // the list is a help: without it the person can still import
    waitingFailed = !notYet(e);
  }
  // the done imports that can still be undone (the core's undo_until), or whose undo was started and is not finished: the core keeps null for the rest
  const now = new Date().toISOString();
  let recent: ImportRun[] = [];
  try {
    const raw = await core.get(PATHS.importRuns('done'));
    recent = checked(() => parseImportRuns(raw)).filter((r) => r.state === 'done' && (r.undoUntil !== null || (r.undo !== null && !r.undo.finished)));
  } catch (e) {
    // a help, like the list above: without it the person can still import
    if (e instanceof CoreError && e.kind === 'signed_out') failWith(e, event);
  }
  const wanted = event.url.searchParams.get('error');
  const flash = readFlash(event.cookies.get(FLASH_NAME));
  if (flash?.kind === 'import_cancelled') event.cookies.delete(FLASH_NAME, { path: '/' });
  return { places, waiting, waitingFailed, recent, now, error: isImportErrorCode(wanted) ? (wanted as ImportErrorCode) : null, cancelled: flash?.kind === 'import_cancelled', zone: shell.zone };
}

async function readItems(core: Core, event: Base, id: string, action: Show, cursor: string | null, limit: number): Promise<{ items: ImportItem[]; nextCursor: string | null }> {
  try {
    const raw = await core.get(PATHS.importItems(id, { action, cursor, limit }));
    return checked(() => parseImportItems(raw));
  } catch (e) {
    // a cursor that has run out (the core says 400): the first rows of the same list
    if (cursor !== null && e instanceof CoreError && e.kind === 'bad_request') redirect(303, `/import/${id}?show=${action}`);
    return failWith(e, event);
  }
}

export async function loadRun(event: RunEvent) {
  const session = requireSession(event);
  const id = event.params.id ?? '';
  if (!isImportId(id)) error(404, { message: 'failed' });
  event.depends('import:run');
  const core = coreFor(session);
  const { shell } = await event.parent();
  let run: ImportRun;
  try {
    const raw = await core.get(PATHS.importOne(id));
    run = checked(() => parseImportRun(raw));
  } catch (e) {
    failWith(e, event);
  }
  const base = { run, zone: shell.zone, now: new Date().toISOString(), show: null as Show | null, items: [] as ImportItem[], nextCursor: null as string | null, held: [] as ImportItem[], heldMore: 0 };
  // only a run waiting to be checked has a list of notes to read
  if (run.state !== 'previewed') return base;
  const show = readShow(event.url.searchParams.get('show'), run.counts);
  const cursorRaw = event.url.searchParams.get('cursor');
  const cursor = cursorRaw !== null && CURSOR.test(cursorRaw) ? cursorRaw : null;
  if (show === null) return base;
  // the held-back files are all asked for at once; when they are the list shown, it is that one read
  const first = await readItems(core, event, id, show, cursor, show === 'refused' ? HELD_ROWS : PAGE_ROWS);
  let held: ImportItem[] = [];
  if (run.counts.refused > 0) held = show === 'refused' && cursor === null ? first.items : (await readItems(core, event, id, 'refused', null, HELD_ROWS)).items;
  // the core gives at most 500 of them: the rest are counted, not hidden
  return { ...base, show, items: first.items, nextCursor: first.nextCursor, held, heldMore: Math.max(0, run.counts.refused - held.length) };
}

// ---- the writes

const origin = (event: Base): string | null => event.request.headers.get('origin');
const stay = (status: number, screen: string, more: Record<string, unknown> = {}) => fail(status, { screen, ...more });

/** One write, with the browser's own Origin. Signed out ends the whole answer; any other trouble is the core's error for the caller to word. */
async function write(event: Base, method: 'POST' | 'DELETE', path: string, body: unknown): Promise<unknown | CoreError> {
  const session = requireSession(event);
  try {
    return await coreFor(session).send(method, path, body, origin(event));
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    if (e.kind === 'signed_out') return failWith(e, event);
    return e;
  }
}
const idOf = (event: ActEvent): string => {
  const id = event.params.id ?? '';
  if (!isImportId(id)) error(404, { message: 'failed' });
  return id;
};

export const chooseActions = {
  /** Cancel an import that is waiting, from the list on Choose. */
  cancel: async (event: Base) => {
    requireSession(event);
    const fd = await event.request.formData();
    const id = fd.get('id');
    if (typeof id !== 'string' || !isImportId(id)) return stay(422, 'failed');
    const r = await write(event, 'DELETE', PATHS.importOne(id), undefined);
    return r instanceof CoreError ? stay(r.kind === 'conflict' ? 409 : 503, 'failed') : { screen: 'cancelled' };
  },
};

export const runActions = {
  commit: async (event: ActEvent) => {
    requireSession(event);
    const id = idOf(event);
    const r = await write(event, 'POST', PATHS.importCommit(id), {});
    if (r instanceof CoreError) {
      if (r.kind === 'conflict' && code(r) === 'expired') return stay(409, 'expired');
      if (r.kind === 'conflict' && code(r) === 'not_previewed') return stay(409, 'moved');
      // The commit may have been sent (a timeout, a failure on the core's side): it may be running or have saved some batches. The run is read again, and says what it is.
      if (r.sent) return { screen: 'committed', state: 'unknown' as const };
      return stay(503, 'commitFailed');
    }
    try {
      // 200 with `done`, or `committing` (another server is writing, or it takes a while): the page then asks again until it is done
      return { screen: 'committed', state: parseImportRun(r).state };
    } catch {
      return { screen: 'committed', state: 'committing' as const };
    }
  },

  cancel: async (event: ActEvent) => {
    requireSession(event);
    const id = idOf(event);
    const r = await write(event, 'DELETE', PATHS.importOne(id), undefined);
    if (r instanceof CoreError) return r.kind === 'conflict' ? stay(409, 'moved') : stay(503, 'cancelFailed');
    event.cookies.set(FLASH_NAME, flashImportCancelled(), { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 120 });
    redirect(303, '/import');
  },

  release: async (event: ActEvent) => {
    requireSession(event);
    const id = idOf(event);
    const fd = await event.request.formData();
    const paths = fd.getAll('path').filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length <= 2000);
    if (paths.length === 0 || paths.length > 5000 || paths.length !== fd.getAll('path').length) return stay(422, 'noneChosen');
    const r = await write(event, 'POST', PATHS.importRelease(id), { paths });
    if (r instanceof CoreError) {
      if (r.kind === 'invalid' && code(r) === 'cannot_release') {
        const list = (r.body as { error?: { paths?: unknown } }).error?.paths;
        return stay(422, 'cannot', { paths: Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string').slice(0, 200) : [] });
      }
      if (r.kind === 'conflict') return code(r) === 'expired' ? stay(409, 'expired') : stay(409, 'moved');
      return stay(503, 'releaseFailed');
    }
    // how many the core brought back is the core's own count (a repeat, or a path it did not take, is not counted)
    try {
      return { screen: 'released', n: parseImportRun(r).reasons.find((x) => x.reason === 'secret_blanked')?.count ?? paths.length };
    } catch {
      return { screen: 'released', n: paths.length };
    }
  },

  undo: async (event: ActEvent) => {
    requireSession(event);
    const id = idOf(event);
    const r = await write(event, 'POST', PATHS.importUndo(id), {});
    if (r instanceof CoreError) {
      if (r.kind === 'conflict') {
        const c = code(r);
        return stay(409, c === 'not_done' ? 'undoNotDone' : c === 'too_late' ? 'undoTooLate' : 'undoFailed');
      }
      // a big undo runs in batches: busy is safe to try again, and an interrupted one goes on where it stopped
      return stay(503, code(r) === 'busy' || r.kind === 'busy' ? 'undoBusy' : 'undoFailed');
    }
    try {
      const u = parseImportUndo(r);
      return { screen: 'undone', archived: u.archived, restored: u.restored, words: u.words };
    } catch {
      // the answer cannot be read: it is not said that anything was undone
      return stay(503, 'undoFailed');
    }
  },
};
