// A one-time note for the page that comes next: "Saved at [time]" after a save, "Deleted, 30 days then gone." (with [Bring it back]) after a delete, "Back in Mine." after a restore, and "The version from [date] is back" after History brings one back, and "Sent to [name]..." after a new
// shared page was sent for approval. It is a short cookie the server sets with the action and takes back when the next page is made, so an address someone is sent
// (?saved=1) can never say it.
import { isDay } from './dates.ts';
export const FLASH_NAME = 'nyx-flash';
/** `deleted.id` is the page that was just deleted, for [Bring it back]; null when the cookie carries none or one that is not a page id (the note is still said, with no button). */
export type Flash = { kind: 'saved'; id: string } | { kind: 'deleted'; id: string | null } | { kind: 'restored'; id: string } | { kind: 'sent'; who: string | null } | { kind: 'checked' } | { kind: 'brought'; id: string; n: number; day: string } | { kind: 'import_cancelled' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The longest name kept in the note, in characters. */
const WHO_MAX = 100;

export const flashSaved = (pageId: string): string => `saved:${pageId}`;
export const flashDeleted = (pageId: string): string => `deleted:${pageId}`;
export const flashRestored = (pageId: string): string => `restored:${pageId}`;
/** `who` is the person asked to decide, when the core says; the note then names them. */
export const flashSent = (who: string | null): string => (who ? `sent:${[...who].slice(0, WHO_MAX).join('')}` : 'sent');

export const flashChecked = (): string => 'checked';
/** After an import was cancelled: "Import cancelled. Nothing was saved." on the Import screen. */
export const flashImportCancelled = (): string => 'import-cancelled';
/** After a version is brought back (History): the page, the version and its day (the person's own), for "The version from [date] is back". */
export const flashBrought = (pageId: string, n: number, day: string): string => `brought:${pageId}:${n}:${day}`;

export function readFlash(v: string | undefined): Flash | null {
  if (v === 'checked') return { kind: 'checked' };
  if (v === 'import-cancelled') return { kind: 'import_cancelled' };
  if (v === 'deleted') return { kind: 'deleted', id: null };
  if (v?.startsWith('deleted:')) return { kind: 'deleted', id: UUID.test(v.slice(8)) ? v.slice(8) : null };
  if (v?.startsWith('restored:') && UUID.test(v.slice(9))) return { kind: 'restored', id: v.slice(9) };
  if (v === 'sent') return { kind: 'sent', who: null };
  if (v?.startsWith('sent:')) {
    const who = v.slice(5);
    return who.length > 0 && [...who].length <= WHO_MAX && !/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(who) ? { kind: 'sent', who } : { kind: 'sent', who: null };
  }
  const b = /^brought:([0-9a-f-]{36}):(\d{1,9}):(\d{4}-\d{2}-\d{2})$/i.exec(v ?? '');
  if (b && UUID.test(b[1]!) && isDay(b[3])) return { kind: 'brought', id: b[1]!, n: Number(b[2]), day: b[3]! };
  if (v?.startsWith('saved:') && UUID.test(v.slice(6))) return { kind: 'saved', id: v.slice(6) };
  return null;
}
