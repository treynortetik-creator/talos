import { describe, expect, it } from 'vitest';
import { clearAllDrafts, clearDraft, draftKey, newDraftKey, readDraft, writeDraft, writeNewDraft, type Draft } from '#lib/draft.ts'
import type { NewValues } from '#lib/newpage.ts';
import type { EditValues } from '#lib/pageform.ts';

const values: EditValues = { title: 'T', oneLine: 'O', body: 'B', sourceText: '', sourceLink: '', sourceDate: '', reviewBy: '' };
const draft: Draft = { base: 3, startedAt: '2026-12-08T01:00:00Z', values };
const mem = (): Storage => {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
  };
};
const blocked = (): Storage => new Proxy({} as Storage, { get: () => () => { throw new Error('blocked'); } });
const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';

describe('the draft kept on this device', () => {
  it('is written and read back whole', () => {
    const s = mem();
    expect(writeDraft(s, draftKey('p', A), draft)).toBe(true);
    expect(readDraft(s, draftKey('p', A))).toEqual(draft);
    expect(readDraft(s, draftKey('p', B))).toBeNull();
  });
  it('every draft goes at sign-out, and nothing else of the device\'s storage does', () => {
    const s = mem();
    writeDraft(s, draftKey('p', A), draft);
    writeDraft(s, draftKey('q', B), draft);
    s.setItem('theme', 'x');
    clearAllDrafts(s);
    expect([...Array(s.length).keys()].map((i) => s.key(i))).toEqual(['theme']);
  });
  it('storage that is blocked never throws: nothing is kept, nothing is read', () => {
    const s = blocked();
    expect(writeDraft(s, 'k', draft)).toBe(false);
    expect(readDraft(s, 'k')).toBeNull();
    expect(() => clearDraft(s, 'k')).not.toThrow();
    expect(() => clearAllDrafts(s)).not.toThrow();
  });
});

describe('the draft of a new shared page', () => {
  const words: NewValues = { title: 'T', oneLine: 'O', body: 'B', sourceText: 'S', sourceDate: '2026-12-07', section: 'Phones', sourceLink: 'https://example.com/n', reviewBy: '2027-05-01' };
  it('goes with every other draft when the person signs out', () => {
    const s = mem();
    s.setItem('theme', 'x');
    writeNewDraft(s, newDraftKey('p', 'team'), words);
    writeNewDraft(s, newDraftKey('q', 'company'), words);
    writeDraft(s, draftKey('p', A), draft);
    clearAllDrafts(s);
    expect(s.length).toBe(1);
    expect(s.getItem('theme')).toBe('x');
  });
});
