import { expect, it, vi } from 'vitest';
import { draftKey, wordsKey, newDraftKey, writeWords, readWords } from '../../src/lib/draft.ts';

it('keeps org editor text out of persistent browser storage when the server withholds a device key', () => {
  const storage = { setItem: vi.fn(), getItem: vi.fn() } as unknown as Storage;
  for (const key of [draftKey('', 'page'), wordsKey('', 'review'), newDraftKey('', 'company')]) {
    expect(writeWords(storage, key, { note: 'Private edit' })).toBe(false);
    expect(readWords(storage, key, ['note'])).toBeNull();
  }
  expect(storage.setItem).not.toHaveBeenCalled();
  expect(storage.getItem).not.toHaveBeenCalled();
});

it('submits a form from the org layout with device drafts disabled', async () => {
  vi.stubEnv('NYX_ORG_ID', 'example');
  try {
    const { ME_BODY, COMPANY_ID } = await import('../mock/fixtures.ts');
    const { placeAnswer } = await import('../mock/places.ts');
    const { load } = await import('../../src/routes/(app)/+layout.server.ts');
    const { loadNew, newActions } = await import('#lib/server/newpage-load.ts');
    const url = new URL('http://localhost/company/new');
    const event = { url, locals: { session: { cookie: 'session' } }, route: { id: '/(app)/company/new' }, params: {},
      isDataRequest: false, cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn() } };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(ME_BODY))
      .mockResolvedValueOnce(Response.json(placeAnswer(COMPANY_ID, 'atlas', 'ok').body))
      .mockResolvedValueOnce(Response.json(ME_BODY))
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal('fetch', fetch);
    const layout = await load(event as unknown as Parameters<typeof load>[0]);
    expect(layout.deviceKey).toBe('');
    const { token } = await loadNew({ ...event, parent: async () => layout }, 'company');
    const body = new URLSearchParams({ token, title: 'Guide', one_line: 'Summary', body: 'Text', source_text: 'Notes', source_date: '2026-01-02' });
    const request = new Request(url, { method: 'POST', body, headers: { origin: url.origin } });
    await expect(newActions('company').suggest({ ...event, request })).rejects.toMatchObject({ status: 303, location: '/company' });
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

vi.mock('$app/env/private', () => ({ NYX_CORE_URL: 'http://localhost', NYX_PUBLIC_URL: 'http://localhost',
  NYX_DRAFT_SECRET: 'test', NYX_GRAPH: '', NYX_HISTORY: '', NYX_REVIEWS: '' }));
