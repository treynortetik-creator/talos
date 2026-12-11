import { CoreError } from './core.ts';
import { PATHS } from './paths.ts';
import { parseConflict, parseFieldErrors, parseSaved, type FieldCode, type FieldKey } from './validate.ts';
import type { Page } from './types.ts';

export type SaveResult =
  /** `changed` is true when the version moved; a dates-only write does not move it, so the caller also compares `page` (null when the answer could not be read). */
  | { kind: 'saved'; changed: boolean; page: Page | null }
  | { kind: 'conflict'; version: number; page: Page }
  | { kind: 'invalid'; errors: Partial<Record<FieldKey, FieldCode>> }
  /** A 403: a refused Origin or a page that is not theirs to change. A save that did not happen: the words stay. */
  | { kind: 'refused' }
  | { kind: 'gone' }
  | { kind: 'failed' };

/**
 * PUT /api/pages/:id (docs/API.md 8.2) with the browser's own Origin. Everything the core can answer becomes one of the kinds above;
 * only "signed out" is thrown, for the caller to end the whole answer. Whatever the core says in words is never kept.
 */
export async function savePage(core: { send: (method: 'PUT', path: string, body: unknown, origin: string | null) => Promise<unknown> }, id: string, body: Record<string, unknown>, origin: string | null): Promise<SaveResult> {
  try {
    const answer = await core.send('PUT', PATHS.page(id), body, origin);
    const base = typeof body.base_version === 'number' ? body.base_version : -1;
    try {
      const page = parseSaved(answer).page;
      return { kind: 'saved', changed: page.version !== base, page };
    } catch {
      // The write happened; only the answer is odd. It is not asked again: that would be a second save.
      return { kind: 'saved', changed: true, page: null };
    }
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    switch (e.kind) {
      case 'signed_out':
        throw e;
      case 'conflict': {
        const c = parseConflict(e.body);
        return c ? { kind: 'conflict', ...c } : { kind: 'failed' };
      }
      case 'invalid':
        return { kind: 'invalid', errors: parseFieldErrors(e.body) };
      case 'not_allowed':
        return { kind: 'refused' };
      case 'not_found':
        return { kind: 'gone' };
      default:
        return { kind: 'failed' };
    }
  }
}

export type DeleteResult =
  | { kind: 'deleted' }
  | { kind: 'conflict'; version: number; page: Page }
  | { kind: 'gone' }
  /** A 403 or a 422: the core refused it, and nothing changed. */
  | { kind: 'refused' }
  | { kind: 'failed' };

/**
 * DELETE /api/pages/:id?base_version=n with the browser's own Origin. A 200 is deleted, and so is a repeat of it (the core answers the same).
 * Only "signed out" is thrown. Whatever else goes wrong is "failed": the page is still there.
 */
export async function deletePage(core: { send: (method: 'DELETE', path: string, body: unknown, origin: string | null) => Promise<unknown> }, id: string, baseVersion: number, origin: string | null): Promise<DeleteResult> {
  try {
    await core.send('DELETE', `${PATHS.page(id)}?base_version=${baseVersion}`, undefined, origin);
    return { kind: 'deleted' };
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    if (e.kind === 'signed_out') throw e;
    if (e.kind === 'conflict') {
      const c = parseConflict(e.body);
      return c ? { kind: 'conflict', ...c } : { kind: 'failed' };
    }
    if (e.kind === 'not_found') return { kind: 'gone' };
    return e.kind === 'not_allowed' || e.kind === 'invalid' ? { kind: 'refused' } : { kind: 'failed' };
  }
}

export type RestoreResult =
  /** A 200: the page is back, with a new version. */
  | { kind: 'restored' }
  /** A 409 not_deleted, and the page can be read: it is already back (a repeat, or another tab did it). */
  | { kind: 'already' }
  /** A 404: none, not theirs, past 30 days or purged. Also a 409 not_deleted whose page then answers 404 (it is not there to go to). */
  | { kind: 'gone' }
  /** Anything else (a network failure, a 5xx, a refused Origin, any other 409): the page may or may not be back. Asking again is safe. */
  | { kind: 'failed' };

/** The core's own code in an error body (`{error: {code}}`), or null. */
const codeOf = (body: unknown): string | null => {
  const c = (body as { error?: { code?: unknown } } | null | undefined)?.error?.code;
  return typeof c === 'string' ? c : null;
};

/**
 * POST /api/pages/:id/restore with the browser's own Origin: no body, no base_version. Only "signed out" is thrown.
 * A restore is safe to repeat: a second call finds the page not deleted and answers 409 not_deleted, which is "already back" once a read of the page
 * agrees (a 404 there means it is not there to go to). So a failure of any kind, "may have been sent" included, is simply offered again;
 * there is no "that may have been sent" screen for it. Only a 409 with the code not_deleted is "already back": any other 409 is a failure.
 */
export async function restorePage(core: { send: (method: 'POST', path: string, body: unknown, origin: string | null) => Promise<unknown>; get: (path: string) => Promise<unknown> }, id: string, origin: string | null): Promise<RestoreResult> {
  try {
    await core.send('POST', PATHS.pageRestore(id), null, origin);
    return { kind: 'restored' };
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    if (e.kind === 'signed_out') throw e;
    if (e.kind === 'not_found') return { kind: 'gone' };
    if (e.kind !== 'conflict' || codeOf(e.body) !== 'not_deleted') return { kind: 'failed' };
  }
  // not_deleted: the page should be live. Read it before sending the person to it.
  try {
    await core.get(PATHS.page(id));
    return { kind: 'already' };
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    if (e.kind === 'signed_out') throw e;
    return e.kind === 'not_found' ? { kind: 'gone' } : { kind: 'failed' };
  }
}

export type CreateResult =
  /** The page is made. `id` is null when the answer could not be read (the write happened; it is not asked again). */
  | { kind: 'created'; id: string | null }
  | { kind: 'invalid'; errors: Partial<Record<FieldKey, FieldCode>> }
  /** A 403: a refused Origin. Nothing was made. */
  | { kind: 'refused' }
  | { kind: 'failed' };

/**
 * POST /api/pages (docs/API.md 8.2.1) with the browser's own Origin: "Start a page in Mine". The words the person searched for are the title and
 * the one line, and the page starts as those words and a new line, so there is something to write under. Only "signed out" is thrown.
 */
export async function createPage(core: { send: (method: 'POST', path: string, body: unknown, origin: string | null) => Promise<unknown> }, words: string, origin: string | null): Promise<CreateResult> {
  try {
    const answer = await core.send('POST', PATHS.pages, { title: words, one_line: words, body: `${words}\n` }, origin);
    try {
      return { kind: 'created', id: parseSaved(answer).page.id };
    } catch {
      return { kind: 'created', id: null };
    }
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    if (e.kind === 'signed_out') throw e;
    if (e.kind === 'invalid') return { kind: 'invalid', errors: parseFieldErrors(e.body) };
    return e.kind === 'not_allowed' ? { kind: 'refused' } : { kind: 'failed' };
  }
}
