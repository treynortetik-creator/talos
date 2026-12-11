// The import answers of the core (GET/POST /api/imports..., the places an import may go to), checked by hand like every answer of the core.
// Each parser rebuilds the object from known fields only. A wrong shape is a ShapeError, never a half-drawn screen.
import { isInstant } from '../dates.ts';
import { bad, id, int, list, nullable, oneOf, rec, str } from './validate.ts';
import type { ImportAction, ImportItem, ImportItems, ImportPlace, ImportRun, ImportUndo } from './types-import.ts';

const STATES = ['uploading', 'previewed', 'committing', 'done', 'failed', 'expired', 'cancelled'] as const;
const ACTIONS = ['new', 'changed', 'same', 'duplicate', 'skipped', 'refused'] as const satisfies readonly ImportAction[];
const KINDS = ['mine', 'team', 'company'] as const;
const instant = (v: unknown, path: string): string => (isInstant(v) ? v : bad(path));

function place(v: unknown, path: string): ImportPlace {
  const o = rec(v, path);
  const kind = oneOf(o.kind, KINDS, `${path}.kind`);
  const pid = kind === 'mine' ? nullable(o.id, (x) => id(x, `${path}.id`)) : id(o.id, `${path}.id`);
  return { kind, id: pid, name: str(o.name, `${path}.name`, 500) };
}

function run(v: unknown, path: string): ImportRun {
  const o = rec(v, path);
  const c = rec(o.counts, `${path}.counts`);
  const l = rec(o.links, `${path}.links`);
  const r = nullable(o.result, (x) => {
    const q = rec(x, `${path}.result`);
    const n = (k: string): number => int(q[k], `${path}.result.${k}`);
    return { created: n('created'), updated: n('updated'), unchanged: n('unchanged'), skipped: n('skipped'), refused: n('refused'), archivedLeftAlone: n('archived_left_alone'), linksResolved: n('links_resolved'), linksUnresolved: n('links_unresolved') };
  });
  return {
    id: id(o.id, `${path}.id`),
    state: oneOf(o.state, STATES, `${path}.state`),
    place: place(o.place, `${path}.place`),
    createdAt: instant(o.created_at, `${path}.created_at`),
    expiresAt: instant(o.expires_at, `${path}.expires_at`),
    counts: { files: int(c.files, `${path}.counts.files`), new: int(c.new, `${path}.counts.new`), changed: int(c.changed, `${path}.counts.changed`), same: int(c.same, `${path}.counts.same`), duplicate: int(c.duplicate, `${path}.counts.duplicate`), skipped: int(c.skipped, `${path}.counts.skipped`), refused: int(c.refused, `${path}.counts.refused`) },
    reasons: list(o.reasons, `${path}.reasons`, (x, p) => ({ reason: str(rec(x, p).reason, `${p}.reason`, 100), count: int(rec(x, p).count, `${p}.count`) }), 100),
    sections: list(o.sections, `${path}.sections`, (x, p) => ({ name: str(rec(x, p).name, `${p}.name`, 500), count: int(rec(x, p).count, `${p}.count`) }), 1_000),
    links: { total: int(l.total, `${path}.links.total`), resolved: int(l.resolved, `${path}.links.resolved`), unresolved: int(l.unresolved, `${path}.links.unresolved`), ambiguous: int(l.ambiguous, `${path}.links.ambiguous`) },
    result: r,
    committedAt: o.committed_at === undefined || o.committed_at === null ? null : instant(o.committed_at, `${path}.committed_at`),
    // not yet sent by every core: absent is "no Undo", never a wrong shape
    undoUntil: o.undo_until === undefined || o.undo_until === null ? null : instant(o.undo_until, `${path}.undo_until`),
    undoneAt: o.undone_at === undefined || o.undone_at === null ? null : instant(o.undone_at, `${path}.undone_at`),
    undo: o.undo === undefined || o.undo === null ? null : undoProgress(o.undo, `${path}.undo`),
  };
}

function undoProgress(v: unknown, path: string): ImportRun['undo'] {
  const u = rec(v, path);
  const finished = typeof u.finished === 'boolean' ? u.finished : bad(`${path}.finished`);
  return { startedAt: instant(u.started_at, `${path}.started_at`), done: int(u.done, `${path}.done`), total: int(u.total, `${path}.total`), finished };
}

/** `{ import }`: the answer of GET, commit, release, cancel and the upload. */
export const parseImportRun = (v: unknown): ImportRun => run(rec(v, 'import').import, 'import');
/** GET /api/imports?state=: `{ imports }`, mine, newest first. */
export const parseImportRuns = (v: unknown): ImportRun[] => list(rec(v, 'imports').imports, 'imports', run, 50);
/** GET /api/imports/places: `{ places }`, Mine first. */
export const parseImportPlaces = (v: unknown): ImportPlace[] => list(rec(v, 'places').places, 'places', place, 500);

function item(v: unknown, path: string): ImportItem {
  const o = rec(v, path);
  const secret = o.secret === undefined ? [] : list(o.secret, `${path}.secret`, (x, p) => {
    const s = rec(x, p);
    return { line: nullable(s.line, (y) => int(y, `${p}.line`)), kind: str(s.kind, `${p}.kind`, 200) };
  }, 200);
  return {
    path: str(o.path, `${path}.path`, 2_000),
    title: nullable(o.title, (x) => str(x, `${path}.title`, 1_000)),
    action: oneOf(o.action, ACTIONS, `${path}.action`),
    reason: nullable(o.reason, (x) => str(x, `${path}.reason`, 100)),
    section: nullable(o.section, (x) => str(x, `${path}.section`, 500)),
    secret,
  };
}

/** GET /api/imports/:id/items: the paths, titles and reasons of the files; no page text. */
export function parseImportItems(v: unknown): ImportItems {
  const o = rec(v, 'items');
  return { items: list(o.items, 'items.items', item, 500), nextCursor: nullable(o.next_cursor, (x) => str(x, 'items.next_cursor', 2_000)) };
}

/** POST /api/imports/:id/undo: the run now, what was done, and the core's own sentence about the pages kept. */
export function parseImportUndo(v: unknown): ImportUndo {
  const o = rec(v, 'undo');
  const u = rec(o.undo, 'undo.undo');
  return {
    run: run(o.import, 'undo.import'),
    archived: int(u.archived, 'undo.undo.archived'),
    restored: int(u.restored, 'undo.undo.restored'),
    keptEdited: int(u.kept_edited, 'undo.undo.kept_edited'),
    words: o.words === undefined || o.words === null ? '' : str(o.words, 'undo.words', 500),
  };
}
