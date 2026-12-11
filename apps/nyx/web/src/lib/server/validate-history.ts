// The answers of History, checked by hand like every answer of the core (a wrong shape is a ShapeError, never a half-drawn screen), and every parser of them in
// this one file: when the core's shape for them changes, this is the only file that does. The diff is the proposal's own (validate-reviews.ts parseDiff).
import { isInstant } from '../dates.ts';
import { parseDiff, whole } from './validate-reviews.ts';
import type { ListRow, RowKind, RowVia, VersionFields, VersionList, VersionView } from './types-history.ts';
import type { PagePerson } from './types.ts';
import { bad, day, int, list, nullable, oneOf, pagePerson, rec, str } from './validate.ts';

const instant = (v: unknown, path: string): string => (isInstant(v) ? v : bad(path));
const bool = (v: unknown, path: string): boolean => (typeof v === 'boolean' ? v : bad(path));
/** A version number: a whole number from 1. */
const version = (v: unknown, path: string): number => {
  const n = int(v, path);
  return n >= 1 ? n : bad(path);
};
const who = (v: unknown, path: string): PagePerson => pagePerson(v, path);

const KINDS = ['create', 'edit', 'check', 'bring_back', 'merge', 'restore', 'import'] as const satisfies readonly RowKind[];
const VIAS = ['web', 'claude', 'brief', 'proposal', 'import'] as const satisfies readonly RowVia[];

function parseRow(v: unknown, path: string): ListRow {
  const o = rec(v, path);
  const kind = oneOf(o.kind, KINDS, `${path}.kind`);
  // `via` and `by` can each be null on an old row; they are always there
  const via = nullable(o.via, (x) => oneOf(x, VIAS, `${path}.via`));
  const by = nullable(o.by, (x) => who(x, `${path}.by`));
  const common = { at: instant(o.at, `${path}.at`), via, summary: str(o.summary, `${path}.summary`, 200) };
  // a check has no version of its own; it carries the fields of a version as null (self_approved false), present and never left out; a version is never a check
  if (o.version === null) {
    if (kind !== 'check') return bad(`${path}.kind`);
    for (const k of ['what_changed', 'suggested_by', 'approved_by', 'brought_back_from'] as const) if (o[k] !== null) bad(`${path}.${k}`);
    if (o.self_approved !== false) bad(`${path}.self_approved`);
    return { version: null, kind, ...common, by };
  }
  const edit = kind === 'check' ? bad(`${path}.kind`) : kind;
  const w = rec(o.what_changed, `${path}.what_changed`);
  const n = version(o.version, `${path}.version`);
  return {
    version: n,
    kind: edit,
    ...common,
    by,
    whatChanged: {
      fields: list(w.fields, `${path}.what_changed.fields`, (x, p) => str(x, p, 100), 20),
      addedLines: int(w.added_lines, `${path}.what_changed.added_lines`),
      removedLines: int(w.removed_lines, `${path}.what_changed.removed_lines`),
    },
    suggestedBy: nullable(o.suggested_by, (x) => who(x, `${path}.suggested_by`)),
    approvedBy: nullable(o.approved_by, (x) => who(x, `${path}.approved_by`)),
    selfApproved: bool(o.self_approved, `${path}.self_approved`),
    // a version cannot bring back itself, or a later one
    broughtBackFrom: nullable(o.brought_back_from, (x) => {
      const b = rec(x, `${path}.brought_back_from`);
      const from = version(b.version, `${path}.brought_back_from.version`);
      return from < n ? { version: from, at: instant(b.at, `${path}.brought_back_from.at`) } : bad(`${path}.brought_back_from.version`);
    }),
  };
}

/**
 * GET /api/pages/:id/versions: newest first, each version older than the one before it (checks are in between, and have no number). On the first part of the list
 * (`first`: no cursor) the newest version is the page's own, `current_version`; a list that is not is a wrong shape.
 */
export function parseVersionList(v: unknown, o: { first?: boolean } = {}): VersionList {
  const o2 = rec(v, 'versions');
  const items = list(o2.items, 'versions.items', parseRow, 100);
  const current = version(o2.current_version, 'versions.current_version');
  let last: number | null = null;
  items.forEach((r, i) => {
    if (r.version === null) return;
    if (last !== null && r.version >= last) bad(`versions.items[${i}].version`);
    if (last === null && o.first === true && r.version !== current) bad(`versions.items[${i}].version`);
    last = r.version;
  });
  const total = int(o2.total, 'versions.total');
  if (total < items.length) bad('versions.total');
  return {
    currentVersion: current,
    total,
    items,
    nextCursor: nullable(o2.next_cursor, (x) => (typeof x === 'string' && /^[A-Za-z0-9_-]{1,2000}$/.test(x) ? x : bad('versions.next_cursor'))),
  };
}

function parseFields(v: unknown, path: string): VersionFields {
  const o = rec(v, path);
  return {
    version: version(o.version, `${path}.version`),
    at: instant(o.at, `${path}.at`),
    by: nullable(o.by, (x) => who(x, `${path}.by`)),
    title: str(o.title, `${path}.title`, 200),
    oneLine: str(o.one_line, `${path}.one_line`, 500),
    body: whole(o.body, `${path}.body`),
    aliases: list(o.aliases, `${path}.aliases`, (x, p) => str(x, p, 200), 50),
    source: nullable(o.source, (x) => {
      const s = rec(x, `${path}.source`);
      return { text: str(s.text, `${path}.source.text`, 1_000), link: nullable(s.link, (l) => str(l, `${path}.source.link`, 4_000)), date: nullable(s.date, (d) => day(d, `${path}.source.date`)) };
    }),
    reviewBy: nullable(o.review_by, (x) => day(x, `${path}.review_by`)),
    checkedDate: nullable(o.checked_date, (x) => day(x, `${path}.checked_date`)),
  };
}

/** GET /api/pages/:id/versions/:n?compare=m. */
export function parseVersionView(v: unknown): VersionView {
  const o = rec(v, 'version');
  const diff = parseDiff(o.diff, 'version.diff', true);
  return { version: parseFields(o.version, 'version.version'), fields: diff.fields, diffText: diff.text };
}
