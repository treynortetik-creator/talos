import { describe, expect, it } from 'vitest';
import { DRAFT_PREFIX, clearAllDrafts, clearDraft, draftKey, newDraftKey, readDraft, readNewDraft, writeDraft, writeNewDraft, type Draft } from '#lib/draft.ts';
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
  it('is keyed by the person and the page, so two people on one device, and two pages, never meet', () => {
    expect(draftKey('abc', A)).toBe(`${DRAFT_PREFIX}abc:${A}`);
    expect(new Set([draftKey('abc', A), draftKey('abc', B), draftKey('def', A)]).size).toBe(3);
  });
  it('is written and read back whole', () => {
    const s = mem();
    expect(writeDraft(s, draftKey('p', A), draft)).toBe(true);
    expect(readDraft(s, draftKey('p', A))).toEqual(draft);
    expect(readDraft(s, draftKey('p', B))).toBeNull();
  });
  it('is cleared by key', () => {
    const s = mem();
    writeDraft(s, draftKey('p', A), draft);
    writeDraft(s, draftKey('p', B), draft);
    clearDraft(s, draftKey('p', A));
    expect(readDraft(s, draftKey('p', A))).toBeNull();
    expect(readDraft(s, draftKey('p', B))).toEqual(draft);
  });
  it('every draft goes at sign-out, and nothing else of the device\'s storage does', () => {
    const s = mem();
    writeDraft(s, draftKey('p', A), draft);
    writeDraft(s, draftKey('q', B), draft);
    s.setItem('theme', 'x');
    clearAllDrafts(s);
    expect([...Array(s.length).keys()].map((i) => s.key(i))).toEqual(['theme']);
  });
  it.each([['not json', '{'], ['null', 'null'], ['a string', '"x"'], ['no values', '{"base":1,"startedAt":"2026-12-08T01:00:00Z"}'], ['a value that is not text', JSON.stringify({ ...draft, values: { ...values, title: 5 } })], ['a missing value', JSON.stringify({ ...draft, values: { title: 'x' } })], ['a version that is not a number', JSON.stringify({ ...draft, base: '3' })], ['a time that is not one', JSON.stringify({ ...draft, startedAt: 'soon' })]])('a draft that is %s is not a draft', (_n, raw) => {
    const s = mem();
    s.setItem(draftKey('p', A), raw);
    expect(readDraft(s, draftKey('p', A))).toBeNull();
  });
  it('storage that is blocked never throws: nothing is kept, nothing is read', () => {
    const s = blocked();
    expect(writeDraft(s, 'k', draft)).toBe(false);
    expect(readDraft(s, 'k')).toBeNull();
    expect(() => clearDraft(s, 'k')).not.toThrow();
    expect(() => clearAllDrafts(s)).not.toThrow();
  });
  it('a storage that is full says the draft was not kept', () => {
    const full = { ...mem(), setItem: () => { throw new DOMException('full', 'QuotaExceededError'); } } as Storage;
    expect(writeDraft(full, 'k', draft)).toBe(false);
  });
});

describe('the draft of a new shared page', () => {
  const words: NewValues = { title: 'T', oneLine: 'O', body: 'B', sourceText: 'S', sourceDate: '2026-12-07', section: 'Phones', sourceLink: 'https://example.com/n', reviewBy: '2027-05-01' };
  it('is keyed by the person and the place, so Company and My team, and two people, never meet', () => {
    expect(newDraftKey('abc', 'team')).toBe(`${DRAFT_PREFIX}abc:new-team`);
    expect(new Set([newDraftKey('abc', 'team'), newDraftKey('abc', 'company'), newDraftKey('def', 'team'), draftKey('abc', A)]).size).toBe(4);
  });
  it('is written and read back whole, and cleared', () => {
    const s = mem();
    expect(writeNewDraft(s, newDraftKey('p', 'team'), words)).toBe(true);
    expect(readNewDraft(s, newDraftKey('p', 'team'))).toEqual(words);
    expect(readNewDraft(s, newDraftKey('p', 'company'))).toBeNull();
    clearDraft(s, newDraftKey('p', 'team'));
    expect(readNewDraft(s, newDraftKey('p', 'team'))).toBeNull();
  });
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
  it('a draft that is not one (not JSON, a field missing, a number for text) is no draft, and a blocked store keeps and gives nothing without throwing', () => {
    const s = mem();
    for (const v of ['not json', '{}', JSON.stringify({ ...words, body: 5 }), 'null', '[]']) {
      s.setItem('k', v);
      expect(readNewDraft(s, 'k'), v).toBeNull();
    }
    expect(readNewDraft(blocked(), 'k')).toBeNull();
    expect(writeNewDraft(blocked(), 'k', words)).toBe(false);
  });
  it('keeps only the fields it knows', () => {
    const s = mem();
    s.setItem('k', JSON.stringify({ ...words, extra: 'x' }));
    expect(readNewDraft(s, 'k')).toEqual(words);
  });
});
