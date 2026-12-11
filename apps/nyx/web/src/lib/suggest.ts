// A suggested change to a shared page: the fields as text, what both the browser and the server need of them (the form a browser posts, the checks made before
// anything is sent, and the body of POST /api/proposals, docs/API.md 11.9). A shared page's change needs a reason, a source and the day of it (UI-SPEC rule 4).
import { isDay } from './dates.ts';
import { linkCode, reviewByCode } from './proposalfields.ts';

export interface SuggestValues {
  /** The words of the page, as the person wants them. */
  body: string;
  reason: string;
  sourceText: string;
  sourceDate: string;
  /** Optional: blank keeps the page's own link. */
  sourceLink: string;
  /** Optional: blank is the core's default (180 days from the day it is approved). */
  reviewBy: string;
}
export const SUGGEST_KEYS = ['body', 'reason', 'sourceText', 'sourceDate', 'sourceLink', 'reviewBy'] as const satisfies readonly (keyof SuggestValues)[];
/** `today`: the day of the source starts as the person's own day (and stays theirs to change). */
export const emptySuggest = (body = '', today = ''): SuggestValues => ({ body, reason: '', sourceText: '', sourceDate: today, sourceLink: '', reviewBy: '' });

/** `sourceLink` and `reviewBy`: the optional ones. `changes`: the core says nothing differs from the page. `reviewer`: nobody can decide. */
export type SuggestKey = (typeof SUGGEST_KEYS)[number] | 'other' | 'changes' | 'reviewer';
export type SuggestCode = 'required' | 'too_long' | 'bad_format';
export type SuggestErrors = Partial<Record<SuggestKey, SuggestCode>>;
/** The core's limits (docs/API.md 3 and the proposal's own: a reason of 2,000). */
export const SUGGEST_MAX = { body: 200_000, reason: 2_000, sourceText: 500 } as const;

const text = (fd: FormData, name: string): string => {
  const v = fd.get(name);
  return typeof v === 'string' ? v : '';
};
/** A browser sends a new line in a box as two characters; the page has one. */
export const unix = (s: string): string => s.replace(/\r\n?/g, '\n');

/** What a browser posts from the form. A field that is missing, or a file, is empty text. */
export const readSuggestForm = (fd: FormData): SuggestValues => ({
  body: unix(text(fd, 'body')),
  reason: unix(text(fd, 'reason')),
  sourceText: text(fd, 'source_text'),
  sourceDate: text(fd, 'source_date'),
  sourceLink: text(fd, 'source_link'),
  reviewBy: text(fd, 'review_by'),
});

/** The version the form was made against: a whole number of up to 9 digits, as written. Null when it is not one (a missing one is never read as 0). */
export const readVersion = (fd: FormData, name = 'base_version'): number | null => {
  const raw = fd.get(name);
  return typeof raw === 'string' && /^\d{1,9}$/.test(raw) && Number(raw) >= 1 ? Number(raw) : null;
};

const blank = (s: string): boolean => !s.trim();
const lineCode = (s: string, max: number): SuggestCode | null => (/[\r\n\u2028\u2029\u0000]/.test(s) ? 'bad_format' : s.length > max ? 'too_long' : null);

/**
 * What is wrong before anything is sent. `missing` is how many of the two things a shared page's change cannot go without (its source and the day of it) are not
 * there at all. `pageBody` is the page's words: a body that is the same is "changes" (the core refuses it too).
 */
export function checkSuggest(v: SuggestValues, pageBody: string): { errors: SuggestErrors; missing: 0 | 1 | 2 } {
  const errors: SuggestErrors = {};
  if (blank(v.body)) errors.body = 'required';
  else if (v.body.length > SUGGEST_MAX.body || v.body.includes('\u0000')) errors.body = v.body.length > SUGGEST_MAX.body ? 'too_long' : 'bad_format';
  else if (v.body === pageBody) errors.changes = 'required';
  if (blank(v.reason)) errors.reason = 'required';
  else if (v.reason.length > SUGGEST_MAX.reason || v.reason.includes('\u0000')) errors.reason = v.reason.length > SUGGEST_MAX.reason ? 'too_long' : 'bad_format';
  if (blank(v.sourceText)) errors.sourceText = 'required';
  else errors.sourceText = lineCode(v.sourceText, SUGGEST_MAX.sourceText) ?? undefined;
  if (blank(v.sourceDate)) errors.sourceDate = 'required';
  else if (!/^\d{4}-\d{2}-\d{2}$/.test(v.sourceDate.trim()) || !isDay(v.sourceDate.trim())) errors.sourceDate = 'bad_format';
  if (linkCode(v.sourceLink)) errors.sourceLink = linkCode(v.sourceLink) as SuggestCode;
  if (reviewByCode(v.reviewBy)) errors.reviewBy = 'bad_format';
  for (const k of Object.keys(errors) as SuggestKey[]) if (!errors[k]) delete errors[k];
  const missing = (errors.sourceText === 'required' ? 1 : 0) + (errors.sourceDate === 'required' ? 1 : 0);
  return { errors, missing: missing as 0 | 1 | 2 };
}

/**
 * The body of POST /api/proposals for a change to a page (docs/API.md 11.9): the version the person started from, the words only when they differ, and the
 * reason and source. "Approve it now" is `approve_now: true`. `brought_back_from` only when the words started as an older version's (History). "Send" names nobody: the core asks the page's owner (or the person, when they own it).
 */
export function suggestBody(v: SuggestValues, pageId: string, baseVersion: number, approveNow: boolean, broughtBackFrom: number | null = null): Record<string, unknown> {
  return {
    page_id: pageId,
    base_version: baseVersion,
    changes: { body: v.body },
    reason: v.reason.trim(),
    // a link left out keeps the page's own; a review day left out is the core's default
    source: { text: v.sourceText.trim(), ...(v.sourceLink.trim() ? { link: v.sourceLink.trim() } : {}), date: v.sourceDate.trim() },
    ...(v.reviewBy.trim() ? { review_by: v.reviewBy.trim() } : {}),
    ...(approveNow ? { approve_now: true } : {}),
    // the change brings an older version of the page back (History's Suggest bringing this back): the core records it on the new version once it is approved
    ...(broughtBackFrom !== null ? { brought_back_from: broughtBackFrom } : {}),
  };
}
