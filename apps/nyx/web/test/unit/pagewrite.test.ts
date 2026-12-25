import { describe, expect, it } from 'vitest';
import { createCore } from '#lib/server/core.ts';
import { deletePage, restorePage, savePage } from '#lib/server/pagewrite.ts'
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
  it('a saved answer we cannot read is still saved (the write happened): it is never asked again', async () => {
    expect((await run(() => j(200, { nonsense: true }))).result).toEqual({ kind: 'saved', changed: true, page: null });
  });
  it('a 409 with a body we cannot read is a failure (nothing is lost: the words stay)', async () => {
    expect((await run(() => j(409, { error: { code: 'version_conflict' } }))).result).toEqual({ kind: 'failed' });
  });
});

describe('deleting a page (DELETE /api/pages/:id?base_version=n)', () => {
  const del = async (res: () => Response | Promise<Response>) => {
    const seen: { url: string; method: string; origin: string | null; body: string | null | undefined }[] = [];
    const core = createCore({ baseUrl: 'http://core.test', cookie: 'nyx_dev=x', fetch: async (url, init) => { seen.push({ url: String(url), method: String(init?.method), origin: new Headers(init?.headers).get('origin'), body: init?.body as string | null | undefined }); return res(); } });
    return { result: await deletePage(core, P(1), 3, 'http://localhost:44942'), seen };
  };
  it('a 403 or a 422 is a refusal (nothing changed, and it is said so); a 500, a core that is down and no network are "failed"', async () => {
    for (const status of [403, 422]) expect((await del(() => j(status, { error: { code: 'x', message: 'x' } }))).result, String(status)).toEqual({ kind: 'refused' });
    for (const status of [500, 503]) expect((await del(() => j(status, { error: { code: 'x', message: 'x' } }))).result, String(status)).toEqual({ kind: 'failed' });
    expect((await del(() => Promise.reject(new TypeError('x')))).result).toEqual({ kind: 'failed' });
  });
});

describe('restoring a page (POST /api/pages/:id/restore)', () => {
  const NOT_DELETED = { error: { code: 'not_deleted', message: 'x' } };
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
  it('a 409 not_deleted whose page cannot be checked (a 500, no network) is failed: it is safe to try again', async () => {
    expect((await restore(() => j(409, NOT_DELETED), () => j(500, {}))).result).toEqual({ kind: 'failed' });
    expect((await restore(() => j(409, NOT_DELETED), down)).result).toEqual({ kind: 'failed' });
  });
});
