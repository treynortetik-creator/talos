// Mine after an import, before Set up is finished (run sheet row 6): GET /api/start says how many pages Mine holds, so the home screen need not
// say "Nothing is saved here yet" to a person whose only pages came from an import.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb } from './helpers.ts';
import { cleanScratch, scratch, uploadZip, zipOf } from './import-helpers.ts';

let db: TestDb; let api: Api;
beforeAll(async () => {
  db = await createTestDb(); await seedWorld(db);
  api = await startApi(db, { imports: { dir: scratch() } });
});
afterAll(async () => { await api.close(); cleanScratch(); await db.drop(); });

const person = async (handle: string) => {
  await db.admin.query('insert into nyx.users (handle, display_name) values ($1, $1)', [handle]);
  return { c: await new Client(api).signIn(handle), id: (await db.admin.query('select id from nyx.users where handle = $1', [handle])).rows[0].id as string };
};

describe('GET /api/start: mine.page_count', () => {
  it('a new person: 0; an import-only person: the imported pages, while Set up is still not started; briefs and put-away pages do not count', async () => {
    const fresh = await person('nell');
    const r0 = (await fresh.c.get('/api/start')).json;
    expect(r0.setup).toEqual({ state: 'not_started' });
    expect(r0.mine).toEqual({ page_count: 0 });

    const imp = await person('omar');
    const up = await uploadZip(imp.c, api, zipOf({ 'Wiki/Kiln.md': '# Kiln\ncone 6\n', 'Wiki/Glaze.md': '# Glaze\nceladon\n', 'Top.md': '# Top\nsee [[Kiln]]\n' }));
    expect(up.status).toBe(201);
    const cm = await imp.c.post(`/api/imports/${up.json.import.id}/commit`, {});
    expect(cm.json.import.state).toBe('done');
    const rows = (await db.admin.query("select source_kind, section from nyx.pages where owner_user = $1 and page_type = 'page' order by title", [imp.id])).rows;
    expect(rows.every((x) => x.source_kind === 'wiki')).toBe(true); // only imported pages, some in a section
    expect(rows.some((x) => x.section !== null)).toBe(true);

    const r1 = (await imp.c.get('/api/start')).json;
    expect(r1.setup).toEqual({ state: 'not_started' }); // Set up is not finished, and the answer says so
    expect(r1.mine).toEqual({ page_count: 3 });
    expect(r1.recent_pages.map((p: any) => p.title).sort()).toEqual(['Glaze', 'Kiln', 'Top']);

    // a brief is not a page of Mine; a page put away is not counted
    await db.admin.query("insert into nyx.pages (place, owner_user, title, page_type, brief_state) values ('mine', $1, 'A brief', 'brief', 'arrived')", [imp.id]);
    const kiln = (await imp.c.get('/api/start')).json.recent_pages.find((p: any) => p.title === 'Kiln');
    expect((await imp.c.del(`/api/pages/${kiln.id}?base_version=${kiln.version}`)).status).toBe(200);
    expect((await imp.c.get('/api/start')).json.mine).toEqual({ page_count: 2 });
    // another person's pages never count
    expect((await fresh.c.get('/api/start')).json.mine).toEqual({ page_count: 0 });
  });
});
