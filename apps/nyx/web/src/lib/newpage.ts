// The new shared page's fields, as text, and what both the browser and the server need of them: the form a browser posts, the checks made before anything is sent
// (a shared page needs an owner, a source and a source date: UI-SPEC rule 4), and the body of POST /api/proposals (docs/API.md 11.9).
import { isDay } from './dates.ts';
import { linkCode, reviewByCode } from './proposalfields.ts';
import type { ListKind } from './places.ts';
import { W } from './words.ts';

export interface NewValues {
  title: string;
  oneLine: string;
  body: string;
  sourceText: string;
  sourceDate: string;
  section: string;
  /** Optional. */
  sourceLink: string;
  /** Optional: blank is the core's default (180 days from the day it is published). */
  reviewBy: string;
}
export const NEW_KEYS = ['title', 'oneLine', 'body', 'sourceText', 'sourceDate', 'section', 'sourceLink', 'reviewBy'] as const satisfies readonly (keyof NewValues)[];
export const emptyNew = (): NewValues => ({ title: '', oneLine: '', body: '', sourceText: '', sourceDate: '', section: '', sourceLink: '', reviewBy: '' });

/** `reviewer`: nobody can decide on pages here (the core's reviewer_id is required). */
export type NewKey = (typeof NEW_KEYS)[number] | 'reviewer' | 'other';
export type NewCode = 'required' | 'too_long' | 'bad_format';
export type NewErrors = Partial<Record<NewKey, NewCode>>;
/** The core's limits (docs/API.md 3, and the proposals' section of 100). */
export const NEW_MAX = { title: 200, oneLine: 500, body: 200_000, sourceText: 500, section: 100, sourceLink: 2_000 } as const;

const text = (fd: FormData, name: string): string => {
  const v = fd.get(name);
  return typeof v === 'string' ? v : '';
};
/** What a browser posts from the form. A field that is missing, or a file, is empty text. */
export const readNewForm = (fd: FormData): NewValues => ({
  title: text(fd, 'title'),
  oneLine: text(fd, 'one_line'),
  body: text(fd, 'body'),
  sourceText: text(fd, 'source_text'),
  sourceDate: text(fd, 'source_date'),
  section: text(fd, 'section'),
  sourceLink: text(fd, 'source_link'),
  reviewBy: text(fd, 'review_by'),
});

const blank = (s: string): boolean => !s.trim();
const oneLineOf = (s: string, max: number): NewCode | null => (/[\r\n\u2028\u2029\u0000]/.test(s) ? 'bad_format' : s.length > max ? 'too_long' : null);

/**
 * What is wrong with the words before they are sent. `missing` is how many of the two things a shared page cannot go without (its source, and the day of it) are
 * not there at all: that is the "Two things are missing" / "One thing is missing" note. A day that is there but is not a day is a field's own error, not "missing".
 */
export function checkNew(v: NewValues): { errors: NewErrors; missing: 0 | 1 | 2 } {
  const errors: NewErrors = {};
  if (blank(v.title)) errors.title = 'required';
  else errors.title = oneLineOf(v.title, NEW_MAX.title) ?? undefined;
  if (blank(v.oneLine)) errors.oneLine = 'required';
  else errors.oneLine = oneLineOf(v.oneLine, NEW_MAX.oneLine) ?? undefined;
  if (blank(v.body)) errors.body = 'required';
  else if (v.body.length > NEW_MAX.body || v.body.includes('\u0000')) errors.body = v.body.length > NEW_MAX.body ? 'too_long' : 'bad_format';
  if (blank(v.sourceText)) errors.sourceText = 'required';
  else errors.sourceText = oneLineOf(v.sourceText, NEW_MAX.sourceText) ?? undefined;
  if (blank(v.sourceDate)) errors.sourceDate = 'required';
  else if (!/^\d{4}-\d{2}-\d{2}$/.test(v.sourceDate.trim()) || !isDay(v.sourceDate.trim())) errors.sourceDate = 'bad_format';
  if (linkCode(v.sourceLink)) errors.sourceLink = linkCode(v.sourceLink) as NewCode;
  if (reviewByCode(v.reviewBy)) errors.reviewBy = 'bad_format';
  if (!blank(v.section)) errors.section = oneLineOf(v.section.trim(), NEW_MAX.section) ?? undefined;
  for (const k of Object.keys(errors) as NewKey[]) if (!errors[k]) delete errors[k];
  const missing = (errors.sourceText === 'required' ? 1 : 0) + (errors.sourceDate === 'required' ? 1 : 0);
  return { errors, missing: missing as 0 | 1 | 2 };
}

/** "Two things are missing" and the like: the note above the form, or null when nothing is missing. */
export function missingNote(kind: ListKind, missing: number): { title: string; body: string } | null {
  return missing === 0 ? null : { title: missing === 1 ? W.newPage.missing.one : W.newPage.missing.two, body: W.newPage.missing.body(kind) };
}

/** What a field says when it is wrong, in the editor's own words. */
export function newErrorWords(k: Exclude<NewKey, 'other' | 'reviewer'>, code: NewCode | undefined): string {
  if (!code) return '';
  const e = W.edit.errors;
  const names = { ...W.edit.errorNames, section: 'a section' };
  const checks = { ...W.edit.errorChecks, section: 'the section' };
  return code === 'required' ? e.required(names[k]) : code === 'too_long' ? e.too_long(NEW_MAX[k as keyof typeof NEW_MAX] ?? 10) : e.bad_format(checks[k]);
}

export type SendMode = 'publish' | 'ask' | 'suggest';
export const isMode = (v: unknown): v is SendMode => v === 'publish' || v === 'ask' || v === 'suggest';
/**
 * The body of POST /api/proposals for a new page (docs/API.md 11.9). `reason` is required by the core and the form has no box for one: it is the one line
 * (what the page is for). A curator's "publish now" is `approve_now: true`. "Ask another curator first" and a suggestion are the same call without it: the
 * core picks who is asked (a curator other than the person, when there is one).
 */
export function proposalBody(v: NewValues, kind: ListKind, teamId: string, mode: SendMode): Record<string, unknown> {
  const section = v.section.trim();
  return {
    new_page: kind === 'team' ? { place: 'team', team_id: teamId } : { place: 'company' },
    changes: { title: v.title.trim(), one_line: v.oneLine.trim(), body: v.body, ...(section ? { section } : {}) },
    reason: v.oneLine.trim(),
    source: { text: v.sourceText.trim(), ...(v.sourceLink.trim() ? { link: v.sourceLink.trim() } : {}), date: v.sourceDate.trim() },
    ...(v.reviewBy.trim() ? { review_by: v.reviewBy.trim() } : {}),
    ...(mode === 'publish' ? { approve_now: true } : {}),
  };
}
