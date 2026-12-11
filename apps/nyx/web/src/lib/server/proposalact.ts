// A write to a proposal (docs/API.md 11.5 to 11.10), or "Still right" (8.2.2), with the browser's own Origin. Everything the core can answer becomes one of the
// kinds below; only "signed out" is thrown, for the caller to answer with the person's words kept. A refusal (any 4xx but 409) and a 409 say nothing was done; a
// timeout, a connection that drops, or a 5xx may have got through, and is never said to be unsent.
import type { SuggestCode } from '../suggest.ts';
import { CoreError } from './core.ts';
import { parseProposalConflict } from './validate-reviews.ts';
import { parseConflict } from './validate.ts';
import type { Page } from './types.ts';
import type { Proposal } from './types-reviews.ts';

export type Fields = { field: string; code: SuggestCode }[];
export type Outcome =
  /** Done. `value` is the answer, to be read by the caller; it is null when it could not be read (the write happened, and is not done again). */
  | { kind: 'ok'; value: unknown }
  /** `raw` is every field the core named and its code as it sent it (a code this app has no word for is `bad_format` in `fields`). */
  | { kind: 'invalid'; fields: Fields; raw?: { field: string; code: string }[] }
  /** The core refused it (a 403, or a 400). Nothing was done. */
  | { kind: 'refused' }
  /** A 404: not there, or not the person's to see. */
  | { kind: 'gone' }
  /** 409 version_conflict: the page moved. `page` is the page now, when the core's answer carried it. */
  | { kind: 'moved'; page: Page | null; version: number | null }
  /** 409 already_decided, proposal_changed or proposer_left: `proposal` is as it is now, when the answer carried it. */
  | { kind: 'decided'; code: string; proposal: Proposal | null }
  | { kind: 'unsure' }
  | { kind: 'unreachable' };

export interface CoreWrites {
  send: (method: 'POST' | 'PUT', path: string, body: unknown, origin: string | null) => Promise<unknown>;
}

/** The body of a 422: which fields were refused and why. Codes only: the core's messages are never shown. */
export function fieldList(v: unknown): Fields {
  const out: Fields = [];
  try {
    const fields = ((v as { error?: { fields?: unknown } } | null)?.error?.fields ?? []) as unknown;
    if (!Array.isArray(fields)) return out;
    for (const f of fields.slice(0, 50) as { field?: unknown; code?: unknown }[]) {
      if (typeof f?.field !== 'string') continue;
      out.push({ field: f.field, code: f.code === 'required' || f.code === 'too_long' ? f.code : 'bad_format' });
    }
  } catch {
    // not the contract's shape: no field is named
  }
  return out;
}

/** Every field and code of a 422 as the core sent them (strings only, at most 50), for a screen that tells one code from another. */
export function rawFields(v: unknown): { field: string; code: string }[] {
  const fields = (v as { error?: { fields?: unknown } } | null)?.error?.fields;
  if (!Array.isArray(fields)) return [];
  return fields.slice(0, 50).flatMap((f: { field?: unknown; code?: unknown }) => (typeof f?.field === 'string' && typeof f?.code === 'string' ? [{ field: f.field, code: f.code }] : []));
}

export async function act(core: CoreWrites, method: 'POST' | 'PUT', path: string, body: unknown, origin: string | null): Promise<Outcome> {
  try {
    return { kind: 'ok', value: await core.send(method, path, body, origin) };
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    switch (e.kind) {
      case 'signed_out':
        throw e;
      case 'invalid':
        return { kind: 'invalid', fields: fieldList(e.body), raw: rawFields(e.body) };
      case 'not_allowed':
        return { kind: 'refused' };
      case 'not_found':
        return { kind: 'gone' };
      case 'unreachable':
        return e.sent ? { kind: 'unsure' } : { kind: 'unreachable' };
      case 'conflict': {
        const c = parseProposalConflict(e.body);
        if (c?.code === 'version_conflict' || (c === null && parseConflict(e.body) !== null)) {
          const m = parseConflict(e.body);
          return { kind: 'moved', page: m?.page ?? null, version: m?.version ?? null };
        }
        return { kind: 'decided', code: c?.code ?? 'already_decided', proposal: c?.proposal ?? null };
      }
      default:
        // a 2xx whose body cannot be read: it was done (and is not done again); a 5xx leaves it unknown; any other answer says nothing was done
        if (e.unreadable) return { kind: 'ok', value: null };
        return e.sent ? { kind: 'unsure' } : { kind: 'refused' };
    }
  }
}
