import { describe, expect, it } from 'vitest';
import { safeReturnTo } from '../src/http.ts';

const ID = '7c0f3a52-1d4e-4b6a-9c3d-2e8f5a1b0c9d';
describe('return_to for the import pages', () => {
  it('accepts /import and /import/<lowercase uuid>', () => {
    expect(safeReturnTo('/import')).toBe('/import');
    expect(safeReturnTo(`/import/${ID}`)).toBe(`/import/${ID}`);
  });
  it('refuses near-misses (the person lands on /)', () => {
    for (const bad of ['/import/../x', `/import/${ID}/x`, '//import', '/Import', '/import?x', '/import/', '/import/abc', `/import/${ID.toUpperCase()}`, `/import/${ID}?x=1`,
      `/import/${ID}#a`, '/import/%2e%2e/x', '/import\\x', `/import/${ID} `, '/import/..%2fx', `/imports/${ID}`, '/import/7c0f3a52-1d4e-4b6a-9c3d-2e8f5a1b0c9']) {
      expect(safeReturnTo(bad), bad).toBe('/');
    }
  });
});
