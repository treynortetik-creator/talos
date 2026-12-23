import { describe, expect, it } from 'vitest';
import { pageView } from '#lib/pageview.ts';
import { parsePage } from '#lib/server/validate.ts';
import { PAGES, P, ZONE } from '../mock/fixtures.ts';

const nb = (t: string): string => t.replace(/ /g, ' ');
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

describe('a page that disagrees', () => {
  it('gives each side its one line, dates and owner, and names both owners', () => {
    const d = view(2).disagreements;
    expect(d).toHaveLength(1);
    expect(d[0]?.body).toBe('Both stay as they are until an owner or curator decides which is right. Until then, check with Dov Pellegrin or Odette Marsh before you rely on it.');
    expect(d[0]?.mine).toMatchObject({ head: 'This page, My team', statement: 'Unopened shelving: 30 days to send back, desks 14.', owner: 'Owner: Dov Pellegrin' });
    expect(nb(d[0]!.mine.sources)).toBe('Source dated Sep 2, 2026, checked Sep 3, 2026');
    expect(d[0]?.other).toMatchObject({ head: 'Returns policy, Company', statement: 'Unopened shelving: 45 days to send back.', owner: 'Owner: Odette Marsh' });
    expect(nb(d[0]!.other.sources)).toBe('Source dated Nov 16, 2026, checked Nov 17, 2026');
    expect(d[0]?.openHref).toBe(`/page/${P(3)}`);
    expect(d[0]?.openLabel).toBe('Open Returns policy');
  });
});
