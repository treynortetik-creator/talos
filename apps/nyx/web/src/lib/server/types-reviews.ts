// What the core sends for a proposal (docs/API.md 6.6, 11.2 to 11.4), as the app reads it: parsed in validate-reviews.ts, from known fields only.
import type { Day, Instant, Page, PagePerson } from './types.ts';

export type ProposalState = 'open' | 'changes_requested' | 'merged' | 'rejected' | 'withdrawn' | 'expired';
export type DecideAs = 'owner' | 'curator';

/** A row of a list (6.6). `waitingDays` is the core's own count. */
export interface ProposalRow {
  id: string;
  kind: 'change' | 'new_page';
  state: ProposalState;
  place: { kind: 'team' | 'company'; name: string };
  page: { id: string; title: string } | null;
  title: string;
  summary: string;
  proposer: PagePerson;
  /** The person who is asked (not always the one who decides). */
  reviewer: PagePerson | null;
  createdAt: Instant;
  waitingDays: number;
  decidedAt: Instant | null;
  decidedBy: PagePerson | null;
  note: string | null;
  selfApproved: boolean;
  decideAs: DecideAs[];
}

export type EventKind = 'created' | 'asked' | 'answered' | 'handed_on' | 'approved' | 'rejected' | 'withdrawn' | 'expired' | 'resubmitted';
export interface ProposalEvent {
  at: Instant;
  kind: EventKind;
  by: PagePerson | null;
  note: string | null;
}

/** The whole proposal (11.2). */
export interface Proposal extends ProposalRow {
  revision: number;
  reason: string;
  source: { text: string; link: string | null; date: Day };
  /** The day it asks the page to be reviewed by; null is the core's default. */
  reviewBy: Day | null;
  ownerTold: boolean;
  baseVersion: number | null;
  currentVersion: number | null;
  pageMoved: boolean;
  decidedAs: DecideAs | null;
  can: { withdraw: boolean; decide: boolean; answer: boolean; resubmit: boolean };
  events: ProposalEvent[];
}

/** One field that differs, apart from the words of the page (11.4 `diff.fields`). */
export interface FieldChange {
  field: string;
  before: string;
  after: string;
}

/** GET /api/proposals/:id (11.4). `proposedBody` is null when the words of the page are not changed. `current` is the page as it is now, when it moved. */
export interface ProposalView {
  proposal: Proposal;
  baseBody: string | null;
  proposedBody: string | null;
  fields: FieldChange[];
  /** The core's unified diff of the words of the page ("" when they are not changed). */
  diffText: string;
  current: Page | null;
}

export interface ProposalList {
  counts: { waiting: number; mine: number; decided: number };
  items: ProposalRow[];
  nextCursor: string | null;
}

/** A page whose review date has passed, that the person owns (GET /api/start `expired_pages`). */
export interface ExpiredPage {
  id: string;
  title: string;
  place: { kind: 'team' | 'company' | 'mine'; name: string };
  reviewBy: Day | null;
  version: number;
}

/** The owner and the curators who may decide on a page (6.3 `deciders`). */
export interface Decider {
  name: string;
  me: boolean;
  role: DecideAs;
}
