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

vi.mock('$app/env/private', () => ({ NYX_CORE_URL: 'http://localhost', NYX_PUBLIC_URL: 'http://localhost',
  NYX_DRAFT_SECRET: 'test', NYX_GRAPH: '', NYX_HISTORY: '', NYX_REVIEWS: '' }));
