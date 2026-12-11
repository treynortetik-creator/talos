import { describe, expect, it } from 'vitest';
import { createCore } from '#lib/server/core.ts';
import { createPage, deletePage, restorePage, savePage } from '#lib/server/pagewrite.ts';
import { PAGES, P } from '../mock/fixtures.ts';

const j = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const run = async (res: () => Response | Promise<Response>, base = 3) => {
  const seen: { url: string; method: string; origin: string | null; body: unknown }[] = [];
  const core = createCore({
    baseUrl: 'http://core.test',
    cookie: 'nyx_dev=x',
    fetch: async (url, init) => {
      seen.push({ url: String(url), method: String(init?.method), origin: new Headers(init?.headers).get('origin'), body: JSON.parse(String(init?.body)) });
      return res();
    },
  });
  const result = await savePage(core, P(1), { base_version: base, title: 'T' }, 'http://localhost:44942');
  return { result, seen };
};
const page = (version: number) => ({ ...(PAGES[P(1)] as object), version });

describe('saving a page', () => {
  it('sends a PUT to the page with the body and the browser\'s own Origin; a new version is a change', async () => {
    const { result, seen } = await run(() => j(200, { page: page(4), saved_at: '2026-12-08T01:41:00Z' }));
    expect(seen).toEqual([{ url: `http://core.test/api/pages/${P(1)}`, method: 'PUT', origin: 'http://localhost:44942', body: { base_version: 3, title: 'T' } }]);
    expect(result).toMatchObject({ kind: 'saved', changed: true, page: { version: 4 } });
  });
  it('a write that changed nothing (the same version) is saved, and no change', async () => {
    expect((await run(() => j(200, { page: page(3), saved_at: '2026-12-08T01:41:00Z' }))).result).toMatchObject({ kind: 'saved', changed: false, page: { version: 3 } });
  });
  it('a saved answer we cannot read is still saved (the write happened): it is never asked again', async () => {
    expect((await run(() => j(200, { nonsense: true }))).result).toEqual({ kind: 'saved', changed: true, page: null });
  });
  it('a 409 is the conflict, with the version now and who saved it', async () => {
    const { result } = await run(() => j(409, { error: { code: 'version_conflict', message: 'x', current_version: 5, current: page(5) } }));
    expect(result).toMatchObject({ kind: 'conflict', version: 5, page: { version: 5 } });
  });
  it('a 409 with a body we cannot read is a failure (nothing is lost: the words stay)', async () => {
    expect((await run(() => j(409, { error: { code: 'version_conflict' } }))).result).toEqual({ kind: 'failed' });
  });
  it('a 422 says which fields', async () => {
    const { result } = await run(() => j(422, { error: { code: 'validation_failed', message: 'x', fields: [{ field: 'title', code: 'required', message: 'm' }] } }));
    expect(result).toEqual({ kind: 'invalid', errors: { title: 'required' } });
  });
  it('a 403 (a refused Origin, or a page that is not the person\'s) is a save that failed: the words stay; a 404 means it is not there', async () => {
    expect((await run(() => j(403, { error: { code: 'forbidden', message: 'x' } }))).result).toEqual({ kind: 'refused' });
    expect((await run(() => j(403, { error: { code: 'bad_origin', message: 'x' } }))).result).toEqual({ kind: 'refused' });
    expect((await run(() => j(404, { error: { code: 'not_found', message: 'x' } }))).result).toEqual({ kind: 'gone' });
  });
  it('a core that is down, a 500 and a dropped connection are all "failed"', async () => {
    expect((await run(() => j(503, { error: { code: 'unavailable', message: 'x' } }))).result).toEqual({ kind: 'failed' });
    expect((await run(() => j(500, { error: { code: 'server_error', message: 'x' } }))).result).toEqual({ kind: 'failed' });
    expect((await run(() => Promise.reject(new TypeError('x')))).result).toEqual({ kind: 'failed' });
  });
  it('signed out is not swallowed: the caller sends the person to sign in', async () => {
    await expect(run(() => j(401, { error: { code: 'unauthenticated', message: 'x' } }))).rejects.toMatchObject({ kind: 'signed_out' });
  });
});

describe('deleting a page (DELETE /api/pages/:id?base_version=n)', () => {
  const del = async (res: () => Response | Promise<Response>) => {
    const seen: { url: string; method: string; origin: string | null; body: string | null | undefined }[] = [];
    const core = createCore({ baseUrl: 'http://core.test', cookie: 'nyx_dev=x', fetch: async (url, init) => { seen.push({ url: String(url), method: String(init?.method), origin: new Headers(init?.headers).get('origin'), body: init?.body as string | null | undefined }); return res(); } });
    return { result: await deletePage(core, P(1), 3, 'http://localhost:44942'), seen };
  };
  it('sends the version in the query, no body, and the browser\'s own Origin', async () => {
    const { result, seen } = await del(() => j(200, { id: P(1), deleted_at: '2026-12-08T01:41:00Z', gone_after: '2027-01-07T01:41:00Z' }));
    expect(seen).toEqual([{ url: `http://core.test/api/pages/${P(1)}?base_version=3`, method: 'DELETE', origin: 'http://localhost:44942', body: undefined }]);
    expect(result).toEqual({ kind: 'deleted' });
  });
  it('a 200 whose body we cannot read is still deleted (it happened)', async () => {
    expect((await del(() => j(200, { odd: 1 }))).result).toEqual({ kind: 'deleted' });
  });
  it('a 403 or a 422 is a refusal (nothing changed, and it is said so); a 500, a core that is down and no network are "failed"', async () => {
    for (const status of [403, 422]) expect((await del(() => j(status, { error: { code: 'x', message: 'x' } }))).result, String(status)).toEqual({ kind: 'refused' });
    for (const status of [500, 503]) expect((await del(() => j(status, { error: { code: 'x', message: 'x' } }))).result, String(status)).toEqual({ kind: 'failed' });
    expect((await del(() => Promise.reject(new TypeError('x')))).result).toEqual({ kind: 'failed' });
  });
  it('a 409 is the conflict; a 404 is gone', async () => {
    expect((await del(() => j(409, { error: { code: 'version_conflict', message: 'x', current_version: 5, current: page(5) } }))).result).toMatchObject({ kind: 'conflict', version: 5, page: { version: 5 } });
    expect((await del(() => j(404, { error: { code: 'not_found', message: 'x' } }))).result).toEqual({ kind: 'gone' });
  });
  it('signed out is thrown', async () => {
    await expect(del(() => j(401, { error: { code: 'unauthenticated', message: 'x' } }))).rejects.toMatchObject({ kind: 'signed_out' });
  });
});

describe('starting a page in Mine (POST /api/pages)', () => {
  const body = { title: 'visitor parking', one_line: 'visitor parking', body: 'visitor parking\n' };
  const start = async (res: () => Response | Promise<Response>) => {
    const seen: { url: string; method: string; origin: string | null; body: unknown }[] = [];
    const core = createCore({ baseUrl: 'http://core.test', cookie: 'nyx_dev=x', fetch: async (url, init) => { seen.push({ url: String(url), method: String(init?.method), origin: new Headers(init?.headers).get('origin'), body: JSON.parse(String(init?.body)) }); return res(); } });
    return { result: await createPage(core, 'visitor parking', 'http://localhost:44942'), seen };
  };
  it('sends the words as the title, the one line and the page (words and a new line), with the browser\'s own Origin', async () => {
    const { result, seen } = await start(() => j(201, { page: { ...(PAGES[P(6)] as object), id: P(7) }, saved_at: '2026-12-08T01:41:00Z' }));
    expect(seen).toEqual([{ url: 'http://core.test/api/pages', method: 'POST', origin: 'http://localhost:44942', body }]);
    expect(result).toEqual({ kind: 'created', id: P(7) });
  });
  it('a 201 we cannot read is still created (the write happened): it is never asked again', async () => {
    expect((await start(() => j(201, { nonsense: true }))).result).toEqual({ kind: 'created', id: null });
  });
  it('a 422 says which fields; a 403 is refused; the rest is failed; signed out is thrown', async () => {
    expect((await start(() => j(422, { error: { code: 'validation_failed', message: 'x', fields: [{ field: 'title', code: 'too_long', message: 'm' }] } }))).result).toEqual({ kind: 'invalid', errors: { title: 'too_long' } });
    expect((await start(() => j(403, { error: { code: 'bad_origin', message: 'x' } }))).result).toEqual({ kind: 'refused' });
    expect((await start(() => j(500, { error: { code: 'server_error', message: 'x' } }))).result).toEqual({ kind: 'failed' });
    expect((await start(() => j(503, { error: { code: 'unavailable', message: 'x' } }))).result).toEqual({ kind: 'failed' });
    await expect(start(() => j(401, { error: { code: 'unauthenticated', message: 'x' } }))).rejects.toMatchObject({ kind: 'signed_out' });
  });
});

describe('restoring a page (POST /api/pages/:id/restore)', () => {
  const NOT_DELETED = { error: { code: 'not_deleted', message: 'x' } };
  const NOT_FOUND = { error: { code: 'not_found', message: 'x' } };
  /** `answers` is what the core says to each call in turn: the POST, then (after a not_deleted) the GET that checks the page is there. */
  const restore = async (...answers: (() => Response | Promise<Response>)[]) => {
    const seen: { url: string; method: string; origin: string | null; body: unknown }[] = [];
    let n = 0;
    const core = createCore({
      baseUrl: 'http://core.test',
      cookie: 'nyx_dev=x',
      fetch: async (url, init) => {
        seen.push({ url: String(url), method: String(init?.method), origin: new Headers(init?.headers).get('origin'), body: init?.body });
        return answers[Math.min(n++, answers.length - 1)]!();
      },
    });
    const result = await restorePage(core, P(1), 'http://localhost:44942');
    return { result, seen };
  };
  const down = () => Promise.reject(new TypeError('fetch failed'));

  it('sends a POST to the restore path with no body and the browser\'s own Origin; a 200 is restored', async () => {
    const { result, seen } = await restore(() => j(200, { page: page(4), restored_at: '2026-12-08T01:41:00Z' }));
    expect(seen).toEqual([{ url: `http://core.test/api/pages/${P(1)}/restore`, method: 'POST', origin: 'http://localhost:44942', body: undefined }]);
    expect(result).toEqual({ kind: 'restored' });
  });
  it('a 409 not_deleted is "already back" only when the page can be read', async () => {
    const { result, seen } = await restore(() => j(409, NOT_DELETED), () => j(200, page(3)));
    expect(result).toEqual({ kind: 'already' });
    expect(seen.map((x) => `${x.method} ${x.url}`)).toEqual([`POST http://core.test/api/pages/${P(1)}/restore`, `GET http://core.test/api/pages/${P(1)}`]);
  });
  it('a 409 not_deleted whose page then answers 404 is gone, not back', async () => {
    expect((await restore(() => j(409, NOT_DELETED), () => j(404, NOT_FOUND))).result).toEqual({ kind: 'gone' });
  });
  it('a 409 not_deleted whose page cannot be checked (a 500, no network) is failed: it is safe to try again', async () => {
    expect((await restore(() => j(409, NOT_DELETED), () => j(500, {}))).result).toEqual({ kind: 'failed' });
    expect((await restore(() => j(409, NOT_DELETED), down)).result).toEqual({ kind: 'failed' });
  });
  it('any other 409 (another code, no readable body) is failed, and the page is not read', async () => {
    for (const body of [{ error: { code: 'version_conflict', message: 'x' } }, { error: {} }, {}, null]) {
      const { result, seen } = await restore(() => j(409, body));
      expect(result, JSON.stringify(body)).toEqual({ kind: 'failed' });
      expect(seen).toHaveLength(1);
    }
    expect((await restore(() => new Response('nope', { status: 409 }))).result).toEqual({ kind: 'failed' });
  });
  it('a 404 is gone', async () => {
    expect((await restore(() => j(404, NOT_FOUND))).result).toEqual({ kind: 'gone' });
  });
  it('a 403 (a refused Origin), a 422, a 500, a core that is down and no network are all failed', async () => {
    for (const r of [() => j(403, { error: { code: 'bad_origin' } }), () => j(422, {}), () => j(500, {}), () => j(503, {}), down]) expect((await restore(r)).result).toEqual({ kind: 'failed' });
  });
  it('a 200 whose body we cannot read is still failed-safe: the write happened, and asking again says already back', async () => {
    expect((await restore(() => new Response('<html>', { status: 200 }))).result).toEqual({ kind: 'failed' });
  });
  it('signed out is thrown, from the POST and from the check', async () => {
    await expect(restore(() => j(401, {}))).rejects.toMatchObject({ kind: 'signed_out' });
    await expect(restore(() => j(409, NOT_DELETED), () => j(401, {}))).rejects.toMatchObject({ kind: 'signed_out' });
  });
});
