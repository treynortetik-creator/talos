import type { NewErrors, NewKey } from '../newpage.ts';
import { CoreError } from './core.ts';
import { PATHS } from './paths.ts';
import { parseProposalMade } from './validate-places.ts';

export type ProposalResult =
  /** Made. `pageId` is the page when it was published at once; `reviewer` is who was asked. Both are null when the answer could not be read (the write happened; it is not asked again). */
  | { kind: 'made'; reviewer: string | null; pageId: string | null }
  | { kind: 'invalid'; errors: NewErrors }
  /** The core refused it (a 403: a refused Origin, or a publish that is not this person's to make; or a 400). Nothing was made. */
  | { kind: 'refused' }
  /** A 404: a team that is not there (or not theirs to see). */
  | { kind: 'gone' }
  /** The request may have reached the core (a timeout, a connection that dropped, a 5xx): the page may be there, or waiting. It is never said to be unsent. */
  | { kind: 'unsure' }
  /** A connect failure: nothing was sent. */
  | { kind: 'unreachable' };

const FIELD: Record<string, NewKey> = {
  'changes.title': 'title', 'changes.one_line': 'oneLine', 'changes.body': 'body', body: 'body', reviewer_id: 'reviewer', 'changes.section': 'section', 'source.text': 'sourceText', 'source.date': 'sourceDate', 'source.link': 'sourceLink', review_by: 'reviewBy', reason: 'oneLine',
};

/** The body of a 422: which fields were refused, and why. Codes only: the core's messages are never shown. */
export function newFieldErrors(v: unknown): NewErrors {
  const out: NewErrors = {};
  try {
    const fields = ((v as { error?: { fields?: unknown } } | null)?.error?.fields ?? []) as unknown;
    if (!Array.isArray(fields)) return out;
    for (const f of fields.slice(0, 50) as { field?: unknown; code?: unknown }[]) {
      let key = typeof f?.field === 'string' ? (FIELD[f.field] ?? 'other') : 'other';
      // nobody to ask is only said for "required" (there is no curator who could decide); any other word about the person asked is no field of ours
      if (key === 'reviewer' && f?.code !== 'required') key = 'other';
      out[key] ??= f?.code === 'required' || f?.code === 'too_long' ? f.code : 'bad_format';
    }
  } catch {
    // not the contract's shape: no field is named
  }
  return out;
}

/**
 * POST /api/proposals (docs/API.md 11.9) with the browser's own Origin: a new shared page. Everything the core can answer becomes one of the kinds above;
 * only "signed out" is thrown, for the caller to end the whole answer.
 */
export async function createProposal(core: { send: (method: 'POST', path: string, body: unknown, origin: string | null) => Promise<unknown> }, body: Record<string, unknown>, origin: string | null): Promise<ProposalResult> {
  try {
    const answer = await core.send('POST', PATHS.proposals, body, origin);
    const made = parseProposalMade(answer);
    return { kind: 'made', reviewer: made?.reviewer ?? null, pageId: made?.pageId ?? null };
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    switch (e.kind) {
      case 'signed_out':
        throw e;
      case 'invalid':
        return { kind: 'invalid', errors: newFieldErrors(e.body) };
      case 'not_allowed':
        return { kind: 'refused' };
      case 'not_found':
        return { kind: 'gone' };
      case 'unreachable':
        return e.sent ? { kind: 'unsure' } : { kind: 'unreachable' };
      case 'conflict':
        // a 409 on a new page says it was not made
        return { kind: 'refused' };
      default:
        // a 2xx whose body cannot be read: it was made (and is not asked again); a 5xx leaves it unknown; any other answer says nothing was done
        if (e.unreadable) return { kind: 'made', reviewer: null, pageId: null };
        return e.sent ? { kind: 'unsure' } : { kind: 'refused' };
    }
  }
}
