import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { withUser } from '../src/db.ts';

// A client whose ROLLBACK fails is in an unknown state (maybe still inside a user's transaction): it must be destroyed.
function fakePool(failRollback: boolean) {
  const released: unknown[] = [];
  const client = {
    query: async (sql: string) => { if (failRollback && sql === 'rollback') throw new Error('connection lost'); return { rows: [] }; },
    release: (arg?: unknown) => { released.push(arg); },
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, released };
}

describe('withUser release', () => {
  it('destroys the connection (release(true)) when ROLLBACK itself fails', async () => {
    const { pool, released } = fakePool(true);
    await expect(withUser(pool, 'u', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(released).toEqual([true]);
  });
  it('returns a healthy connection normally after a failure that rolled back cleanly, and after success', async () => {
    const a = fakePool(false);
    await expect(withUser(a.pool, 'u', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    const b = fakePool(false);
    await withUser(b.pool, 'u', async () => 1);
    expect(a.released).toEqual([undefined]); expect(b.released).toEqual([undefined]);
  });
});
