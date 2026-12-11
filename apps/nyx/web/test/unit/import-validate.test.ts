// What the core says about an import is checked by hand, like every answer of the core. The shapes are the contract's (nyx main, the import routes and their tests).
import { describe, expect, it } from 'vitest';
import { ShapeError } from '../../src/lib/server/validate.ts';
import { parseImportItems, parseImportPlaces, parseImportRun, parseImportRuns, parseImportUndo } from '../../src/lib/server/validate-import.ts';

const ID = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const run = (over: Record<string, unknown> = {}) => ({
  id: ID, state: 'previewed', place: { kind: 'mine', id: null, name: 'Mine' }, created_at: '2026-11-27T10:00:00Z', expires_at: '2026-11-28T10:00:00Z',
  counts: { files: 11, new: 7, changed: 0, same: 0, duplicate: 0, skipped: 3, refused: 1 }, reasons: [{ reason: 'hidden', count: 1 }], sections: [{ name: 'Glaze', count: 1 }],
  links: { total: 5, resolved: 4, unresolved: 1, ambiguous: 0 }, result: null, ...over,
});

describe('one import', () => {
  it('is read into the screen\'s own names', () => {
    expect(parseImportRun({ import: run() })).toEqual({
      id: ID, state: 'previewed', place: { kind: 'mine', id: null, name: 'Mine' }, createdAt: '2026-11-27T10:00:00Z', expiresAt: '2026-11-28T10:00:00Z',
      counts: { files: 11, new: 7, changed: 0, same: 0, duplicate: 0, skipped: 3, refused: 1 }, reasons: [{ reason: 'hidden', count: 1 }], sections: [{ name: 'Glaze', count: 1 }],
      links: { total: 5, resolved: 4, unresolved: 1, ambiguous: 0 }, result: null, committedAt: null, undoUntil: null, undoneAt: null, undo: null,
    });
  });
  it("an undo's progress, while it runs and after; absent or null is no undo started", () => {
    const result = { created: 1, updated: 0, unchanged: 0, skipped: 0, refused: 0, archived_left_alone: 0, links_resolved: 0, links_unresolved: 0 };
    const mid = parseImportRun({ import: run({ state: 'done', result, undo_until: null, undo: { started_at: '2026-11-27T10:00:00Z', done: 40, total: 135, finished: false } }) });
    expect(mid.undo).toEqual({ startedAt: '2026-11-27T10:00:00Z', done: 40, total: 135, finished: false });
    expect(mid.undoUntil).toBeNull();
    expect(parseImportRun({ import: run({ state: 'done', result }) }).undo).toBeNull();
    expect(parseImportRun({ import: run({ state: 'done', result, undo: null }) }).undo).toBeNull();
    expect(() => parseImportRun({ import: run({ state: 'done', result, undo: { started_at: '2026-11-27T10:00:00Z', done: 40, total: 135, finished: 'no' } }) })).toThrow();
  });

  it('a done one has its result, and undo_until when the core says it', () => {
    const result = { created: 7, updated: 0, unchanged: 0, skipped: 3, refused: 1, archived_left_alone: 0, links_resolved: 4, links_unresolved: 1 };
    const r = parseImportRun({ import: run({ state: 'done', result, undo_until: '2026-11-28T10:30:00Z', committed_at: '2026-11-27T10:30:00Z' }) });
    expect(r.result).toEqual({ created: 7, updated: 0, unchanged: 0, skipped: 3, refused: 1, archivedLeftAlone: 0, linksResolved: 4, linksUnresolved: 1 });
    expect(r.undoUntil).toBe('2026-11-28T10:30:00Z');
    expect(r.undoneAt).toBeNull();
    expect(parseImportRun({ import: run({ state: 'done', result, undo_until: '2026-11-28T10:30:00Z', undone_at: '2026-11-27T11:00:00Z' }) }).undoneAt).toBe('2026-11-27T11:00:00Z');
  });
  it('every state of the contract; any other is a wrong shape', () => {
    for (const state of ['uploading', 'previewed', 'committing', 'done', 'failed', 'expired', 'cancelled']) expect(parseImportRun({ import: run({ state }) }).state).toBe(state);
    expect(() => parseImportRun({ import: run({ state: 'sometime' }) })).toThrow(ShapeError);
  });
  it('the place of a team or the company has its id; mine has none', () => {
    expect(parseImportRun({ import: run({ place: { kind: 'team', id: ID, name: 'Atlas' } }) }).place).toEqual({ kind: 'team', id: ID, name: 'Atlas' });
    expect(parseImportRun({ import: run({ place: { kind: 'company', id: ID, name: 'Example Co' } }) }).place.kind).toBe('company');
    expect(() => parseImportRun({ import: run({ place: { kind: 'elsewhere', id: null, name: 'x' } }) })).toThrow(ShapeError);
  });
  it('a wrong shape is named by its field, never by its value', () => {
    const cases: Record<string, unknown> = { counts: { files: -1 }, id: '', created_at: 'yesterday', reasons: 'none', links: null, sections: [{ name: 3, count: 1 }] };
    for (const [k, v] of Object.entries(cases)) expect(() => parseImportRun({ import: run({ [k]: v }) }), k).toThrow(ShapeError);
    expect(() => parseImportRun({})).toThrow(ShapeError);
    expect(() => parseImportRun(null)).toThrow(ShapeError);
  });
  it('keeps only known fields: nothing the core adds is sent on', () => {
    expect(Object.keys(parseImportRun({ import: run({ extra: 'x', items: [1] }) })).sort()).toEqual(['committedAt', 'counts', 'createdAt', 'expiresAt', 'id', 'links', 'place', 'reasons', 'result', 'sections', 'state', 'undo', 'undoUntil', 'undoneAt']);
  });
});

describe('the list of mine', () => {
  it('is the runs, newest first as sent', () => {
    expect(parseImportRuns({ imports: [run(), run({ id: '8c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f02' })] }).map((r) => r.id)).toEqual([ID, '8c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f02']);
    expect(parseImportRuns({ imports: [] })).toEqual([]);
    expect(() => parseImportRuns({ imports: {} })).toThrow(ShapeError);
  });
});

describe('the places an import may go to', () => {
  it('mine first as sent; the id of mine is null', () => {
    const p = parseImportPlacesOf([{ kind: 'mine', id: null, name: 'Mine' }, { kind: 'team', id: ID, name: 'Atlas' }, { kind: 'company', id: ID, name: 'Example Co' }]);
    expect(p.map((x) => x.kind)).toEqual(['mine', 'team', 'company']);
    expect(p[0]).toEqual({ kind: 'mine', id: null, name: 'Mine' });
  });
  it('a place with no id that is not mine is a wrong shape', () => {
    expect(() => parseImportPlacesOf([{ kind: 'team', id: null, name: 'Atlas' }])).toThrow(ShapeError);
  });
});
const parseImportPlacesOf = (places: unknown[]) => parseImportPlaces({ places });

describe('the items of an import', () => {
  it('path, title, action, reason and section; a refused one says where its secrets are', () => {
    const r = parseImportItems({
      items: [
        { path: 'Home.md', title: 'Home', action: 'new', reason: null, section: null, page_id: null },
        { path: 'Keys.md', title: null, action: 'refused', reason: 'secret', section: null, page_id: null, secret: [{ line: 2, kind: 'private key block' }, { line: null, kind: 'secret in the file name' }] },
      ],
      next_cursor: 'abc',
    });
    expect(r.nextCursor).toBe('abc');
    expect(r.items[0]).toEqual({ path: 'Home.md', title: 'Home', action: 'new', reason: null, section: null, secret: [] });
    expect(r.items[1]!.secret).toEqual([{ line: 2, kind: 'private key block' }, { line: null, kind: 'secret in the file name' }]);
  });
  it('never carries a page id or page text on to the browser', () => {
    const r = parseImportItems({ items: [{ path: 'a.md', title: 'A', action: 'changed', reason: null, section: null, page_id: ID, body: 'secret text' }], next_cursor: null });
    expect(JSON.stringify(r)).not.toContain(ID);
    expect(JSON.stringify(r)).not.toContain('secret text');
  });
  it('an action the contract does not have is a wrong shape', () => {
    expect(() => parseImportItems({ items: [{ path: 'a.md', title: null, action: 'maybe', reason: null, section: null, page_id: null }], next_cursor: null })).toThrow(ShapeError);
  });
  it('a cursor is text or null', () => {
    expect(parseImportItems({ items: [], next_cursor: null }).nextCursor).toBeNull();
    expect(() => parseImportItems({ items: [], next_cursor: 3 })).toThrow(ShapeError);
  });
});

describe('an undo', () => {
  it('the run, the counts and the core\'s own words', () => {
    const u = parseImportUndo({ import: run({ state: 'done' }), undo: { archived: 120, restored: 15, kept_edited: 3, kept_ids: [ID] }, words: '3 pages kept because they were edited after the import' });
    expect(u).toMatchObject({ archived: 120, restored: 15, keptEdited: 3, words: '3 pages kept because they were edited after the import' });
    expect(u.run.id).toBe(ID);
    expect(JSON.stringify(u)).not.toContain('kept_ids');
  });
  it('the words may be missing or null (the core may say nothing of the pages kept)', () => {
    const u = { archived: 1, restored: 0, kept_edited: 0, kept_ids: [] };
    expect(parseImportUndo({ import: run({ state: 'done' }), undo: u }).words).toBe('');
    expect(parseImportUndo({ import: run({ state: 'done' }), undo: u, words: null }).words).toBe('');
  });
  it('the words may be empty; the counts must be counts', () => {
    expect(parseImportUndo({ import: run({ state: 'done' }), undo: { archived: 1, restored: 0, kept_edited: 0, kept_ids: [] }, words: '' }).words).toBe('');
    expect(() => parseImportUndo({ import: run(), undo: { archived: 'x', restored: 0, kept_edited: 0, kept_ids: [] }, words: '' })).toThrow(ShapeError);
  });
});
