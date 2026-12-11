import { afterEach, describe, expect, it } from 'vitest';
import { listed } from '../real/env.ts';
import { noneRan } from '../real/require-ran.ts';

const was = process.env.NYX_REAL_ROUTES;
afterEach(() => {
  if (was === undefined) delete process.env.NYX_REAL_ROUTES;
  else process.env.NYX_REAL_ROUTES = was;
});

describe('which groups of the real-core tests run', () => {
  it('unset, empty or only commas is an error that says what to set', () => {
    for (const v of [undefined, '', ' ', ',', ' , ,']) {
      if (v === undefined) delete process.env.NYX_REAL_ROUTES;
      else process.env.NYX_REAL_ROUTES = v;
      expect(() => listed(), String(v)).toThrow(/set NYX_REAL_ROUTES=home,page/);
    }
  });
  it('an unknown name is an error; known names are listed', () => {
    process.env.NYX_REAL_ROUTES = 'home,nope';
    expect(() => listed()).toThrow(/unknown name "nope"/);
    process.env.NYX_REAL_ROUTES = 'home, page, history';
    expect([...listed()]).toEqual(['home', 'page', 'history']);
    process.env.NYX_REAL_ROUTES = 'graph';
    expect([...listed()]).toEqual(['graph']);
  });
  it('a run in which nothing passed is a failed run', () => {
    expect(noneRan(0)).toBe(true);
    expect(noneRan(1)).toBe(false);
  });
});
