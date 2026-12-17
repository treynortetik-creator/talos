// Proof: nyx.import_ledger_counts (a definer function over a table nyx_app cannot read) answers only for an import the caller owns.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';

let db: TestDb; let w: World;
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); });
afterAll(async () => { await db.drop(); });

/** An import of `user` with one ledger row per kind in `kinds` (each on its own fresh page). */
async function importWith(user: string, kinds: ('created' | 'changed')[]): Promise<string> {
  const id = (await db.admin.query("insert into nyx.imports (user_id, place, state) values ($1, 'mine', 'done') returning id", [user])).rows[0].id as string;
  for (const kind of kinds) {
    const page = (await db.admin.query("insert into nyx.pages (place, owner_user, title) values ('mine', $1, 'ledger page') returning id", [user])).rows[0].id as string;
    await db.admin.query('insert into nyx.import_pages (import_id, page_id, kind, from_version, to_version) values ($1, $2, $3, $4, 2)', [id, page, kind, kind === 'created' ? null : 1]);
  }
  return id;
}
const counts = async (user: string, imp: string) =>
  Object.fromEntries((await as<{ kind: string; n: number }>(db, user, 'select kind, n from nyx.import_ledger_counts($1)', [imp])).rows.map((r) => [r.kind, r.n]));

describe('nyx.import_ledger_counts across users', () => {
  it('the owner gets the counts of their own import, per kind', async () => {
    const a = await importWith(w.ana, ['created', 'created', 'changed']);
    expect(await counts(w.ana, a)).toEqual({ created: 2, changed: 1 });
  });
  it("another user gets no rows for someone else's import", async () => {
    const a = await importWith(w.ana, ['created', 'changed']);
    expect(await counts(w.ben, a)).toEqual({});
    expect(await counts(w.ana, a)).toEqual({ created: 1, changed: 1 });
  });
  it("a user's own import id never includes the other user's rows", async () => {
    const a = await importWith(w.ana, ['created', 'created', 'created']);
    const b = await importWith(w.ben, ['changed']);
    expect(await counts(w.ben, b)).toEqual({ changed: 1 });
    expect(await counts(w.ana, b)).toEqual({});
    expect(await counts(w.ana, a)).toEqual({ created: 3 });
  });
});
