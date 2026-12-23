import { describe, expect, it } from 'vitest';
import { BRIEFS, ME_STATES, P, PAGES, SETUP, START } from '../mock/fixtures.ts';

describe('the mock core, against what the app reads', () => {
  it('uses only the invented names (a closed list), so no name from a board or from the real world gets in', () => {
    const OK = new Set(['Tamsin Okafor', 'Bram Ostrow', 'Lucinda Varga', 'Dov Pellegrin', 'Odette Marsh', 'Idris Calloway', 'Sunniva Roe', 'Quentin Ashby', 'Ana', 'Ben', 'Alex Example']);
    const people = new Set<string>();
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (typeof o.display_name === 'string') people.add(o.display_name);
        if (typeof o.name === 'string' && typeof o.first === 'string') people.add(o.name);
        Object.values(o).forEach(walk);
      }
    };
    walk([START, PAGES, ME_STATES, SETUP, BRIEFS]);
    expect([...people].filter((n) => !OK.has(n))).toEqual([]);
    expect(people.size).toBeGreaterThan(5);
    expect((ME_STATES.default as { company: { name: string } }).company.name).toBe('Quillon Works');
    expect(P(1)).toBe('00000000-0000-4000-8000-000000000001');
  });
});
