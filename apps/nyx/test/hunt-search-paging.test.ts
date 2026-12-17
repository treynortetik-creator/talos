import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, seedWorld, PAST, FUTURE, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';

let db: TestDb; let w: World; let api: Api; let ben: Client;
const N = 60;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  ben = await new Client(api).signIn('ben');
  // One statement: same updated_at, rank, place and dates for every page.
  await db.admin.query(
    `insert into nyx.pages (place, owner_user, title, one_line, aliases, body, source, source_date, checked_date, review_by)
     select 'company', $1, 'Zebrafoo note ' || g, '', '{}', 'zebrafoo words here', 'handbook', $2, $2, $3 from generate_series(1, $4) g`,
    [w.ana, PAST, FUTURE, N]);
});
afterAll(async () => { await api.close(); await db.drop(); });

describe('GET /api/search paging', () => {
  it('walking every page with the cursor returns each matching page exactly once', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const r: any = await ben.get(`/api/search?q=zebrafoo&limit=7${cursor ? `&cursor=${cursor}` : ''}`);
      expect(r.status).toBe(200);
      expect(r.json.counts.all).toBe(N);
      seen.push(...r.json.items.map((x: any) => x.id));
      cursor = r.json.next_cursor;
      if (!cursor) break;
    }
    const dupes = seen.length - new Set(seen).size;
    expect({ returned: seen.length, distinct: new Set(seen).size, dupes }).toEqual({ returned: N, distinct: N, dupes: 0 });
  });
});
