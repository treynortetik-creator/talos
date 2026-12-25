import { describe, expect, it } from 'vitest';
import { pageView } from '#lib/pageview.ts';
import { parsePage } from '#lib/server/validate.ts';
import { PAGES, P, ZONE } from '../mock/fixtures.ts';
const view = (n: number, o: { saved?: boolean; team?: boolean; patch?: (j: Record<string, any>) => void } = {}) => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const j = JSON.parse(JSON.stringify(PAGES[P(n)])) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  o.patch?.(j);
  return pageView(parsePage(j), ZONE, o.saved ?? false, o.team ?? true);
};

describe('a page of mine (PageMine)', () => {
  it('page links: one the server resolved is a link to its page, one it did not is plain words; [[ ]] never shows', () => {
    const first = view(1).blocks[0];
    expect(first?.t).toBe('p');
    const text = JSON.stringify(first);
    expect(text).toContain('Weekend door cover');
    expect(text).toContain('the office calendar');
    expect(text).not.toContain('[[');
    expect(text.match(/"t":"link"/g)).toHaveLength(1);
    expect(text).toContain(`"href":"/page/${P(2)}"`);
  });
});

describe('a team or company page (PageTeam)', () => {
  it('names the place, never a pronoun, and offers "Suggest a change" only when the server says propose', () => {
    const v = view(2);
    expect(v.placeLine).toBe('My team, Dispatch');
    expect(v.whoDecides).toBe('Dov Pellegrin owns this page. The owner or a curator decides.');
    expect(v.actions).toEqual({ edit: false, suggestForTeam: false, suggestChange: true });
    expect(view(3).placeLine).toBe('Company, Quillon Works');
    expect(view(2, { patch: (j) => (j.can.propose = false) }).actions.suggestChange).toBe(false);
  });
});
