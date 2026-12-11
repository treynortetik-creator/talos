// What the core's import answers (docs: the import routes, nyx main) are read into. The browser is sent these and nothing else: no page id, no page text.
export type ImportState = 'uploading' | 'previewed' | 'committing' | 'done' | 'failed' | 'expired' | 'cancelled';
export type ImportAction = 'new' | 'changed' | 'same' | 'duplicate' | 'skipped' | 'refused';
export type ImportPlaceKind = 'mine' | 'team' | 'company';
/** `id` is null for Mine, and the team's id for a team or the company. */
export interface ImportPlace {
  kind: ImportPlaceKind;
  id: string | null;
  name: string;
}
export interface ImportCounts {
  files: number;
  new: number;
  changed: number;
  same: number;
  duplicate: number;
  skipped: number;
  refused: number;
}
export interface ImportResult {
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  refused: number;
  archivedLeftAlone: number;
  linksResolved: number;
  linksUnresolved: number;
}
export interface ImportRun {
  id: string;
  state: ImportState;
  place: ImportPlace;
  createdAt: string;
  /** A previewed run is kept 24 hours. */
  expiresAt: string;
  counts: ImportCounts;
  reasons: { reason: string; count: number }[];
  sections: { name: string; count: number }[];
  links: { total: number; resolved: number; unresolved: number; ambiguous: number };
  result: ImportResult | null;
  /** Until when a done import can be undone (the core adds it with `committed_at`); null when the core does not say, and Undo is then not shown. */
  undoUntil: string | null;
  /** When it was undone; null while it has not been. Undo is shown only while `undoUntil` is ahead and this is null. */
  undoneAt: string | null;
  /** When it was brought in (done runs); null when the core does not say. */
  committedAt: string | null;
  /** An undo once started: how far it got. Null until one starts. While `finished` is false the owner can finish it at any time (the core's undo_until is then null). */
  undo: { startedAt: string; done: number; total: number; finished: boolean } | null;
}
/** Where a secret is, in words: a line number (null when it is the file as a whole) and the core's kind. Never a value. */
export interface ImportSecretSpot {
  line: number | null;
  kind: string;
}
export interface ImportItem {
  path: string;
  title: string | null;
  action: ImportAction;
  reason: string | null;
  section: string | null;
  secret: ImportSecretSpot[];
}
export interface ImportItems {
  items: ImportItem[];
  nextCursor: string | null;
}
export interface ImportUndo {
  run: ImportRun;
  archived: number;
  restored: number;
  keptEdited: number;
  /** The core's own sentence about the pages kept ("3 pages kept because they were edited after the import"); shown as it is. */
  words: string;
}
