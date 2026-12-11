// A proposal as the core sends it (docs/API.md 6.6, 11.2 to 11.4) and the other answers of the suggestion and review screens, checked by hand like every answer
// of the core. A wrong shape is a ShapeError, never a half-drawn screen. Each parser rebuilds the object from known fields only.
import { isInstant } from '../dates.ts';
import { bad, day, id, int, list, nullable, oneOf, pagePerson, parsePage, placeOf, readReview, rec, str } from './validate.ts';
import type { Decider, DecideAs, EventKind, ExpiredPage, FieldChange, Proposal, ProposalEvent, ProposalList, ProposalRow, ProposalState, ProposalView } from './types-reviews.ts';
import type { PagePerson } from './types.ts';

const STATES = ['open', 'changes_requested', 'merged', 'rejected', 'withdrawn', 'expired'] as const satisfies readonly ProposalState[];
const ROLES = ['owner', 'curator'] as const satisfies readonly DecideAs[];
const EVENTS = ['created', 'asked', 'answered', 'handed_on', 'approved', 'rejected', 'withdrawn', 'expired', 'resubmitted'] as const satisfies readonly EventKind[];

const instant = (v: unknown, path: string): string => (isInstant(v) ? v : bad(path));
const bool = (v: unknown, path: string): boolean => (typeof v === 'boolean' ? v : bad(path));
/** A text of the page itself: never cut (a cut diff would say something false), only refused when it is more than the core ever sends. */
export const whole = (v: unknown, path: string): string => (typeof v === 'string' && v.length <= 2_000_000 ? v : bad(path));
const person = (v: unknown, path: string): PagePerson => pagePerson(v, path);

/** A row of a list, and the start of a whole proposal (6.6). */
export function parseRow(v: unknown, path: string): ProposalRow {
  const o = rec(v, path);
  const place = placeOf(o.place, `${path}.place`);
  if (place.kind === 'mine') bad(`${path}.place.kind`);
  return {
    id: id(o.id, `${path}.id`),
    kind: oneOf(o.kind, ['change', 'new_page'] as const, `${path}.kind`),
    state: oneOf(o.state, STATES, `${path}.state`),
    place: { kind: place.kind as 'team' | 'company', name: place.name },
    page: nullable(o.page, (x) => {
      const p = rec(x, `${path}.page`);
      return { id: id(p.id, `${path}.page.id`), title: str(p.title, `${path}.page.title`, 1_000) };
    }),
    title: str(o.title, `${path}.title`, 1_000),
    summary: str(o.summary, `${path}.summary`, 2_000),
    proposer: person(o.proposer, `${path}.proposer`),
    reviewer: nullable(o.reviewer, (x) => person(x, `${path}.reviewer`)),
    createdAt: instant(o.created_at, `${path}.created_at`),
    waitingDays: int(o.waiting_days, `${path}.waiting_days`),
    decidedAt: nullable(o.decided_at, (x) => instant(x, `${path}.decided_at`)),
    decidedBy: nullable(o.decided_by, (x) => person(x, `${path}.decided_by`)),
    note: nullable(o.note, (x) => str(x, `${path}.note`, 2_000)),
    selfApproved: bool(o.self_approved, `${path}.self_approved`),
    decideAs: list(o.decide_as, `${path}.decide_as`, (x, p) => oneOf(x, ROLES, p), 2),
  };
}

/** The whole proposal (11.2). */
export function parseProposal(v: unknown, path = 'proposal'): Proposal {
  const o = rec(v, path);
  const src = rec(o.source, `${path}.source`);
  const can = rec(o.can, `${path}.can`);
  return {
    ...parseRow(v, path),
    revision: int(o.revision, `${path}.revision`),
    reason: str(o.reason, `${path}.reason`, 2_000),
    source: { text: str(src.text, `${path}.source.text`, 1_000), link: nullable(src.link, (x) => str(x, `${path}.source.link`, 4_000)), date: day(src.date, `${path}.source.date`) },
    reviewBy: nullable(o.review_by, (x) => day(x, `${path}.review_by`)),
    ownerTold: bool(o.owner_told, `${path}.owner_told`),
    baseVersion: nullable(o.base_version, (x) => int(x, `${path}.base_version`)),
    currentVersion: nullable(o.current_version, (x) => int(x, `${path}.current_version`)),
    pageMoved: bool(o.page_moved, `${path}.page_moved`),
    decidedAs: nullable(o.decided_as, (x) => oneOf(x, ROLES, `${path}.decided_as`)),
    can: { withdraw: bool(can.withdraw, `${path}.can.withdraw`), decide: bool(can.decide, `${path}.can.decide`), answer: bool(can.answer, `${path}.can.answer`), resubmit: bool(can.resubmit, `${path}.can.resubmit`) },
    events: list(o.events, `${path}.events`, (x, p): ProposalEvent => {
      const e = rec(x, p);
      return { at: instant(e.at, `${p}.at`), kind: oneOf(e.kind, EVENTS, `${p}.kind`), by: nullable(e.by, (b) => person(b, `${p}.by`)), note: nullable(e.note, (n) => str(n, `${p}.note`, 2_000)) };
    }, 200),
  };
}

/** The answers that are the proposal itself (answer, withdraw: the bare proposal), or wrap it (decide, resubmit, create: `{ proposal }`). */
export const parseBare = (v: unknown): Proposal => parseProposal(v);
export const parseWrapped = (v: unknown): Proposal => parseProposal(rec(v, 'answer').proposal);

const fieldText = (v: unknown, path: string): string => {
  if (v === null) return '';
  if (typeof v === 'string') return str(v, path, 2_000);
  if (Array.isArray(v)) return v.slice(0, 50).map((x, i) => str(x, `${path}[${i}]`, 200)).join(', ');
  return bad(path);
};
/** A source as one line of words (History keeps a changed source in the field list, where a proposal tells it on its own line): "text, day". */
const sourceText = (v: unknown, path: string): string => {
  if (v === null || typeof v === 'string') return fieldText(v, path);
  const o = rec(v, path);
  const text = str(o.text, `${path}.text`, 1_000);
  return o.date === undefined || o.date === null ? text : `${text}, ${day(o.date, `${path}.date`)}`;
};

/** What a diff says (11.4 `diff`, and the same shape in GET /api/pages/:id/versions/:n): the other fields that differ, and the unified diff of the words ("" when they do not differ). */
export interface Diff {
  fields: FieldChange[];
  text: string;
}
/**
 * One diff object. A proposal tells its source on its own line, so there `source` is left out of the field list; a version keeps it (`keepSource`).
 * The text is never cut, so a diff cannot say something false; "The change is too large to show." (over 5,000 lines) comes in the text, as the core's own line.
 */
export function parseDiff(v: unknown, path: string, keepSource = false): Diff {
  const diff = rec(v, path);
  const body = rec(diff.body, `${path}.body`);
  const fields = list(diff.fields, `${path}.fields`, (x, p): FieldChange | null => {
    const f = rec(x, p);
    const field = str(f.field, `${p}.field`, 100);
    if (field === 'source') return keepSource ? { field, before: sourceText(f.before, `${p}.before`), after: sourceText(f.after, `${p}.after`) } : null;
    return { field, before: fieldText(f.before, `${p}.before`), after: fieldText(f.after, `${p}.after`) };
  }, 20).filter((f): f is FieldChange => f !== null);
  return { fields, text: whole(body.text, `${path}.body.text`) };
}

/** GET /api/proposals/:id (11.4). `source` is left out of the field list: it is told on its own line. */
export function parseProposalView(v: unknown): ProposalView {
  const o = rec(v, 'view');
  const proposed = rec(o.proposed, 'view.proposed');
  const base = nullable(o.base, (x) => rec(x, 'view.base'));
  const diff = parseDiff(o.diff, 'view.diff');
  return {
    proposal: parseProposal(o.proposal, 'view.proposal'),
    baseBody: base ? whole(base.body, 'view.base.body') : null,
    proposedBody: proposed.body === null ? null : whole(proposed.body, 'view.proposed.body'),
    fields: diff.fields,
    diffText: diff.text,
    current: nullable(o.current, (x) => parsePage(x)),
  };
}

/** GET /api/proposals (11.3). */
export function parseProposalList(v: unknown): ProposalList {
  const o = rec(v, 'proposals');
  const c = rec(o.counts, 'proposals.counts');
  return {
    counts: { waiting: int(c.waiting, 'proposals.counts.waiting'), mine: int(c.mine, 'proposals.counts.mine'), decided: int(c.decided, 'proposals.counts.decided') },
    items: list(o.items, 'proposals.items', parseRow, 100),
    nextCursor: nullable(o.next_cursor, (x) => (typeof x === 'string' && x.length > 0 && x.length <= 2_000 ? x : bad('proposals.next_cursor'))),
  };
}

/** The owner and the curators of a page, from the raw answer (6.3 `deciders`); none for a page that has none. */
export function parseDeciders(v: unknown): Decider[] {
  const o = rec(v, 'page');
  if (o.deciders === undefined) return [];
  return list(o.deciders, 'page.deciders', (x, p): Decider => {
    const d = rec(x, p);
    const who = pagePerson(d.person, `${p}.person`);
    return { name: who.name, me: who.me, role: oneOf(d.role, ROLES, `${p}.role`) };
  }, 200);
}

/** The pages to check again, from GET /api/start: only what the row draws and what "Still right" sends. */
export function parseExpired(v: unknown): ExpiredPage[] {
  const o = rec(v, 'start');
  const e = rec(o.expired_pages, 'start.expired_pages');
  return list(e.items, 'start.expired_pages.items', (x, p): ExpiredPage => {
    const r = rec(x, p);
    return {
      id: id(r.id, `${p}.id`),
      title: str(r.title, `${p}.title`, 1_000),
      place: placeOf(r.place, `${p}.place`),
      reviewBy: nullable(r.review, (y) => readReview(y, `${p}.review`).by),
      version: int(r.version, `${p}.version`),
    };
  }, 20);
}

/** The body of a 409 that is about a proposal (already_decided, proposal_changed, proposer_left): `{ error: { code, proposal } }`. Null for anything else. */
export function parseProposalConflict(v: unknown): { code: string; proposal: Proposal | null } | null {
  try {
    const e = rec(rec(v, 'conflict').error, 'conflict.error');
    const code = str(e.code, 'conflict.error.code', 100);
    let proposal: Proposal | null = null;
    try {
      proposal = e.proposal === undefined ? null : parseProposal(e.proposal, 'conflict.error.proposal');
    } catch {
      proposal = null;
    }
    return { code, proposal };
  } catch {
    return null;
  }
}
