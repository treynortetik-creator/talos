import { unionAliases, type ExistingNote, type NoteWrite, type Outcome, type Sink, type WriteOp } from '../../src/import/plan.ts';

interface Row extends ExistingNote { write: NoteWrite }

/** In-memory stand-in for the real write path. */
export class MemorySink implements Sink {
  rows = new Map<string, Row>();
  calls: string[] = [];
  failOn: string | null = null;
  chunks: number[] = [];
  ops: WriteOp[] = [];

  async existing(): Promise<ExistingNote[]> {
    return [...this.rows.values()].map(({ key, hash, archived, editedInNyx }) => ({ key, hash, archived, editedInNyx }));
  }
  async write(ops: WriteOp[]): Promise<Outcome[]> {
    this.chunks.push(ops.length);
    this.ops.push(...ops);
    return ops.map(({ kind, note }) => {
      this.calls.push(`${kind}:${note.key}`);
      if (this.failOn === note.key) return 'failed';
      const r = this.rows.get(note.key);
      if (kind === 'create') {
        if (r) return 'stale';
        this.rows.set(note.key, { key: note.key, hash: note.hash, archived: note.superseded, editedInNyx: false, write: note }); // superseded: archived right after the insert
      } else {
        if (!r || r.archived || r.editedInNyx) return 'stale';
        r.hash = note.hash;
        if (note.superseded) r.archived = true;
        r.write = { ...note, aliases: unionAliases(r.write.aliases, note.aliases) }; // the Sink contract: never drop an alias the page has
      }
      return 'written';
    });
  }
  edit(key: string): void { this.rows.get(key)!.editedInNyx = true; }
  /** The server adds an alias by itself (an old title kept on rename). Must not count as an edit by the person. */
  serverAlias(key: string, alias: string): void { const r = this.rows.get(key)!; r.write = { ...r.write, aliases: [...r.write.aliases, alias] }; }
  archive(key: string): void { this.rows.get(key)!.archived = true; }
  snapshot(): string { return JSON.stringify([...this.rows.entries()].sort(([a], [b]) => (a < b ? -1 : 1))); }
}
