import type pg from 'pg';

/**
 * Says how the version the next write makes came to be (History: its kind and via), for the writes a person's own session makes on a Mine page:
 * create, edit, import or restore, and a via of web, claude, brief or import. The database believes nothing else from here (see migration 030).
 * `via` goes back to what it was when the write is done; the kind is cleared.
 */
export async function noting<T>(c: pg.PoolClient, note: { kind?: 'create' | 'edit' | 'import' | 'restore'; via?: 'brief' | 'import' }, fn: () => Promise<T>): Promise<T> {
  const prev = (await c.query("select coalesce(current_setting('nyx.v_via', true), '') as v")).rows[0].v as string;
  await c.query("select set_config('nyx.v_kind', $1, true), set_config('nyx.v_via', $2, true)", [note.kind ?? '', note.via ?? prev]);
  try {
    return await fn();
  } finally {
    await c.query("select set_config('nyx.v_kind', '', true), set_config('nyx.v_via', $1, true)", [prev]);
  }
}
