// What the core sends for History (routes proposed in the History slice; docs/FOLLOWUPS.md), as the app reads it: parsed in validate-history.ts, from known fields only.
import type { Day, Instant, PagePerson } from './types.ts';
import type { FieldChange } from './types-reviews.ts';

export type RowKind = 'create' | 'edit' | 'check' | 'bring_back' | 'merge' | 'restore' | 'import';
export type RowVia = 'web' | 'claude' | 'brief' | 'proposal' | 'import';

/** One version, a row of the list, newest first. */
export interface VersionRow {
  version: number;
  at: Instant;
  /** The version's editor (null on an old row). For a merged proposal this is the person who applied it (`approvedBy`); the proposer is `suggestedBy`. */
  by: PagePerson | null;
  kind: Exclude<RowKind, 'check'>;
  /** Null on an old row (made before the core wrote the channel). */
  via: RowVia | null;
  /** What happened, in the core's own plain words (never text of the page): the row's headline. */
  summary: string;
  /** The names of the fields that differ from the version before: title, one_line, aliases, body, source, review_by, ... */
  whatChanged: { fields: string[]; addedLines: number; removedLines: number };
  suggestedBy: PagePerson | null;
  approvedBy: PagePerson | null;
  selfApproved: boolean;
  /** The older version this one brought back, and when that one was made; null for any other change. */
  broughtBackFrom: { version: number; at: Instant } | null;
}
/** A check, from the audit: in the list, with no version of its own. It cannot be chosen, compared or brought back. */
export interface CheckRow {
  version: null;
  at: Instant;
  by: PagePerson | null;
  kind: 'check';
  via: RowVia | null;
  summary: string;
}
export type ListRow = VersionRow | CheckRow;

/** GET /api/pages/:id/versions. `total` is every row of the whole list (checks too). */
export interface VersionList {
  currentVersion: number;
  total: number;
  items: ListRow[];
  nextCursor: string | null;
}

/** One version's own words and fields. */
export interface VersionFields {
  version: number;
  at: Instant;
  by: PagePerson | null;
  title: string;
  oneLine: string;
  body: string;
  aliases: string[];
  source: { text: string; link: string | null; date: Day | null } | null;
  reviewBy: Day | null;
  checkedDate: Day | null;
}

/** GET /api/pages/:id/versions/:n?compare=m: the version, and what differs between it and the one compared with (the page now when none is named). */
export interface VersionView {
  version: VersionFields;
  fields: FieldChange[];
  /** The core's unified diff of the words ("" when they do not differ; "The change is too large to show." over 5,000 lines). */
  diffText: string;
}
