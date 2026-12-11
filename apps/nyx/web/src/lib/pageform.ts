// The editor's fields, as text, and the few things done with them that both the browser and the server need:
// what changed (for the discard question), what is sent to the core, the form a browser posts, and "Put both in the page".
import { isInstant } from './dates.ts';
import type { Page } from './server/types.ts';
import { W } from './words.ts';

export interface EditValues {
  title: string;
  oneLine: string;
  body: string;
  sourceText: string;
  sourceLink: string;
  sourceDate: string;
  reviewBy: string;
}
export const EDIT_KEYS = ['title', 'oneLine', 'body', 'sourceText', 'sourceLink', 'sourceDate', 'reviewBy'] as const satisfies readonly (keyof EditValues)[];

export const valuesOf = (p: Page): EditValues => ({
  title: p.title,
  oneLine: p.oneLine,
  body: p.body,
  sourceText: p.source?.name ?? '',
  sourceLink: p.source?.link ?? '',
  sourceDate: p.source?.date ?? '',
  reviewBy: p.review?.by ?? '',
});

export type Changed = keyof typeof W.edit.changeNames;
/** What differs, in the order of the form. The source's name and link are one thing to a person: "the source". */
export function changedFields(was: EditValues, now: EditValues): Changed[] {
  const out: Changed[] = [];
  if (was.title !== now.title) out.push('title');
  if (was.oneLine !== now.oneLine) out.push('oneLine');
  if (was.body !== now.body) out.push('body');
  if (was.sourceText !== now.sourceText || was.sourceLink !== now.sourceLink) out.push('source');
  if (was.sourceDate !== now.sourceDate) out.push('sourceDate');
  if (was.reviewBy !== now.reviewBy) out.push('reviewBy');
  return out;
}

/** "changes to the title and the page": the [what changed] of the discard question. Empty when nothing did. */
export function whatChanged(fields: Changed[]): string {
  if (!fields.length) return '';
  const names = fields.map((f) => W.edit.changeNames[f]);
  const list = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
  return W.edit.changesTo(list);
}

const blank = (s: string): boolean => !s.trim();

/** The body of PUT /api/pages/:id (docs/API.md 8.2): the version it started from and every field of the form. */
export function putBody(v: EditValues, baseVersion: number, hadReview: boolean): Record<string, unknown> {
  const source = blank(v.sourceText) && blank(v.sourceDate) ? null : { text: v.sourceText.trim(), link: blank(v.sourceLink) ? null : v.sourceLink.trim(), date: blank(v.sourceDate) ? null : v.sourceDate.trim() };
  return {
    base_version: baseVersion,
    title: v.title.trim(),
    one_line: v.oneLine.trim(),
    body: v.body,
    source,
    // null clears the date; leaving it out means unchanged; an empty string is refused. So: emptied and set before is null, empty and still empty is nothing.
    ...(blank(v.reviewBy) ? (hadReview ? { review_by: null } : {}) : { review_by: v.reviewBy.trim() }),
  };
}

const text = (fd: FormData, name: string): string => {
  const v = fd.get(name);
  return typeof v === 'string' ? v : '';
};
const whole = (s: string): number | null => (/^\d{1,9}$/.test(s) ? Number(s) : null);

/** What a browser posts from the editor. A field that is missing, or a file, is empty text. */
export function readForm(fd: FormData): { values: EditValues; baseVersion: number | null; currentVersion: number | null; hadReview: boolean; startedAt: string | null } {
  const started = text(fd, 'started_at');
  return {
    values: { title: text(fd, 'title'), oneLine: text(fd, 'one_line'), body: text(fd, 'body'), sourceText: text(fd, 'source_text'), sourceLink: text(fd, 'source_link'), sourceDate: text(fd, 'source_date'), reviewBy: text(fd, 'review_by') },
    baseVersion: whole(text(fd, 'base_version')),
    currentVersion: whole(text(fd, 'current_version')),
    hadReview: text(fd, 'had_review') === '1',
    startedAt: isInstant(started) ? started : null,
  };
}

/** "Put both in the page": the saved passage, then the person's own, whole. Everything else stays as the person wrote it. */
export function mergeBoth(mine: EditValues, saved: EditValues): EditValues {
  const parts = [saved.body, mine.body].filter((b) => !blank(b));
  const body = parts.length === 2 && parts[0] === parts[1] ? parts[0]! : parts.join('\n\n');
  return { ...mine, body };
}
