// The pure parts of the import screens: what is checked on the device before anything is sent, what the counts and the reasons say, how a held-back file is told,
// and how long a check is kept. No request is made here. The words are in words-import.ts.
import { addDays, dayOf, daysBetween, formatDayShort, formatTime } from './dates.ts';
import type { ImportCounts, ImportItem, ImportPlace } from './server/types-import.ts';
import { KIND_IN_NAME, KIND_NAME, KIND_STILL, KIND_UNREAD, type ImportErrorCode } from './words-import.ts';
import { W } from './words.ts';

/** The edge's own cap, and the core's: nothing over these is sent. */
export const IMPORT_MAX_BYTES = 200 * 1024 * 1024;
export const IMPORT_MAX_FILES = 5_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isImportId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

/** What is refused on the device, with no request: nothing picked, more than 200 MB, more than 5,000 files. */
export function checkPicked(files: readonly { size: number }[]): 'nothing' | 'picked_too_large' | 'too_many_files' | null {
  if (files.length === 0) return 'nothing';
  if (files.reduce((n, f) => n + f.size, 0) > IMPORT_MAX_BYTES) return 'picked_too_large';
  return files.length > IMPORT_MAX_FILES ? 'too_many_files' : null;
}

/** The `place` part of the upload: mine, company, or team:<id>. */
export const placeValue = (p: Pick<ImportPlace, 'kind' | 'id'>): string => (p.kind === 'team' && p.id ? `team:${p.id}` : p.kind === 'company' ? 'company' : 'mine');

/** Each answer of the core has its own line. `status` 0 is a connection that dropped. */
export function errorCodeFor(status: number, code: string | null): ImportErrorCode {
  if (status === 0) return 'network';
  switch (status) {
    case 413:
      // only the core's own codes name a cause; anything else (an edge's plain 413, a proxy's) is a size refused by something else
      return code === 'too_many_files' ? 'too_many_files' : code === 'too_large' ? 'too_large' : 'refused_size';
    case 422:
      return code === 'zip_bomb' ? 'zip_bomb' : code === 'bad_zip' ? 'bad_zip' : code === 'unreadable_upload' ? 'unreadable_upload' : 'other';
    case 408:
      return code === 'upload_too_slow' ? 'upload_too_slow' : 'upload_stalled';
    case 429:
      return code === 'too_many_imports' ? 'too_many_imports' : code === 'too_much_staged' ? 'too_much_staged' : 'other';
    case 503:
      return 'busy';
    case 504:
      return code === 'check_timeout' ? 'check_timeout' : 'other';
    case 403:
      return code === 'not_yours' ? 'not_yours' : 'other';
    case 415:
      return 'unsupported';
    default:
      return 'other';
  }
}
/** The codes that can come back to /import?error= (the no-script form post): only ours. */
export const isImportErrorCode = (v: unknown): v is ImportErrorCode => typeof v === 'string' && Object.hasOwn(W.import.upload.errors, v);

export const readyCount = (c: ImportCounts): number => c.new + c.changed;

/** Reasons that are counted somewhere else: they come in (same title, secrets blanked) or are held back (secret). */
const NOT_HERE = new Set(['same_title', 'secret_blanked', 'secret']);
/** The "Not brought in" rows: every other reason, in the core's order, in plain words. */
export const notBroughtRows = (reasons: readonly { reason: string; count: number }[]): { reason: string; text: string }[] =>
  reasons.filter((r) => !NOT_HERE.has(r.reason) && r.count > 0).map((r) => ({ reason: r.reason, text: W.import.check.notBroughtCount(r.reason, r.count) }));
export const sameTitleCount = (reasons: readonly { reason: string; count: number }[]): number => reasons.find((r) => r.reason === 'same_title')?.count ?? 0;

const SHOWS = ['new', 'changed', 'same', 'skipped', 'refused', 'duplicate'] as const;
export type Show = (typeof SHOWS)[number];
/** A tab for each kind of file that there are some of. */
export const tabsOf = (c: ImportCounts): { key: Show; label: string; n: number }[] =>
  SHOWS.filter((k) => c[k] > 0).map((k) => ({ key: k, label: W.import.check.tabs[k] ?? k, n: c[k] }));
/** Which list the address asks for; one that is not a kind, or has nothing in it, is the first that has something. */
export function readShow(v: string | null, c: ImportCounts): Show | null {
  const tabs = tabsOf(c);
  return tabs.find((t) => t.key === v)?.key ?? tabs[0]?.key ?? null;
}

/** Where the secrets are, one row each: lines in a row (one after the other, in the core's order) with one reason are one row. */
export function spotRows(secret: { line: number | null; kind: string }[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < secret.length; ) {
    const s = secret[i]!;
    let j = i;
    if (s.line !== null) while (j + 1 < secret.length && secret[j + 1]!.kind === s.kind && secret[j + 1]!.line === secret[j]!.line! + 1) j += 1;
    out.push(j > i ? W.import.held.spotRange(s.line!, secret[j]!.line!, s.kind) : W.import.held.spot(s.line, s.kind));
    i = j + 1;
  }
  return out;
}

/** A held-back file: whether it can come in with its secrets blanked, what is said when it cannot, and where its secrets are, in words. */
export function heldItem(item: ImportItem): { releasable: boolean; blanks: boolean; note: string | null; spots: string[] } {
  const kinds = item.secret.map((s) => s.kind);
  // no secret named at all: the core had nothing to blank (it could not read the file), so there is no copy to release
  const note = kinds.includes(KIND_IN_NAME) ? W.import.held.inName : kinds.includes(KIND_STILL) ? W.import.held.stillSecret : kinds.includes(KIND_UNREAD) || item.secret.length === 0 ? W.import.held.unreadable : null;
  const spots = spotRows(item.secret);
  // a file only its name looked secret for comes in as it is: nothing is blanked in it
  const blanks = !(item.secret.length > 0 && kinds.every((k) => k === KIND_NAME));
  return { releasable: note === null, blanks, note, spots: note ? [] : spots };
}

/**
 * The 25% step the upload has just reached, when it is newer than the last one said: 25, 50, 75 or 100 (the newest, when it jumps). A screen reader
 * is told at these steps and not at every byte.
 */
export function announceStep(loaded: number, total: number, last: number): number | null {
  if (total <= 0) return null;
  const step = Math.min(100, Math.floor((loaded / total) * 4) * 25);
  return step > last && step > 0 ? step : null;
}

/** "3:40 PM tomorrow", "3:40 PM today", or "Dec 2, 3:40 PM": when a check runs out, in the person's own zone. */
export function untilWords(expiresAt: string, zone: string, nowAt: string): string {
  const t = formatTime(expiresAt, zone);
  const ahead = daysBetween(dayOf(nowAt, zone), dayOf(expiresAt, zone));
  if (ahead === 0) return `${t} today`;
  if (ahead === 1) return `${t} tomorrow`;
  return `${formatDayShort(dayOf(expiresAt, zone), addDays(dayOf(nowAt, zone), 0))}, ${t}`;
}
