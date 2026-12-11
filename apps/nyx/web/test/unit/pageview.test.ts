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
  it('says where it is, and which actions this person has', () => {
    const v = view(1);
    expect(v.placeLine).toBe('Mine, only you can see this');
    expect(v.actions).toEqual({ edit: true, suggestForTeam: true, suggestChange: false });
    expect(v.whoDecides).toBeNull();
  });
  it('offers "Suggest it for My team" only to a person who is in a team', () => {
    expect(view(1, { team: false }).actions).toMatchObject({ edit: true, suggestForTeam: false });
  });
  it('the facts: you as owner, the source with its own date, checked, review by with "In date"', () => {
    const f = view(1).facts;
    expect(f.owner).toBe('You');
    expect({ ...f.source, date: nb(f.source!.date!) }).toEqual({ name: 'Chat with Lucinda Varga', link: 'https://chat.example.test/c/9', date: 'Dec 7, 2026' });
    expect(nb(f.checked)).toBe('Dec 8, 2026');
    expect(f.review).toEqual({ date: expect.any(String), chip: { text: 'In date', tone: 'plain' } });
  });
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
  it('a raw text with | (as the real core sends it: the whole text between the brackets) links, and shows the words after the bar', () => {
    const v = view(1, { patch: (j) => ((j.body = 'See [[Small target two|two]] and [[Small target one]].'), (j.links = [{ raw: 'Small target two|two', id: P(2) }])) });
    const first = v.blocks[0] as { t: 'p'; c: { t: string; href?: string; c?: { v: string }[]; v?: string }[] };
    const link = first.c.find((n) => n.t === 'link')!;
    expect(link.href).toBe(`/page/${P(2)}`);
    expect(link.c?.[0]?.v).toBe('two');
    expect(JSON.stringify(first)).toContain('Small target one'); // the other one is not in the list: plain words
    expect(first.c.filter((n) => n.t === 'link')).toHaveLength(1);
  });
  it('a page with no links in its list has no page link at all', () => {
    expect(JSON.stringify(view(1, { patch: (j) => (j.links = []) }).blocks[0])).not.toContain('"link"');
  });
  it('the last change is the one history row, in the person\'s time, and says who saved it', () => {
    const h = view(1).history!;
    expect([h.what, nb(h.when)]).toEqual(['Version 3, saved by you', 'Dec 8, 2026, 6:41 AM']);
    expect(view(3).history?.what).toBe('Version 2, suggested and approved by Odette Marsh');
    expect(view(2).history?.what).toBe('Version 5, saved by Dov Pellegrin');
  });
  it('"Linked from" lists the pages the server says link here, with their place, and says when there are more', () => {
    const v = view(1);
    expect(v.linkedFrom.map((l) => [l.title, l.line, l.href])).toEqual([
      ['Weekend door cover', 'My team', `/page/${P(2)}`],
      ['Office calendar', 'Company', `/page/${P(3)}`],
    ]);
    expect(v.linkedMore).toBe(false);
    expect(view(1, { patch: (j) => (j.linked_from_more = true) }).linkedMore).toBe(true);
    expect(view(6).linkedFrom).toEqual([]);
  });
});

describe('Mine, just saved (PageMineSaved)', () => {
  it('says the time of the newest version', () => {
    expect(nb(view(1, { saved: true }).saved!)).toBe('Saved at 6:41 AM');
    expect(view(1).saved).toBeNull();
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
  it('a page of mine owned by me on a shared place says "You own this page."', () => {
    expect(view(2, { patch: (j) => (j.owner.is_me = true) }).whoDecides).toBe('You own this page.');
  });
  it('a page with no owner says nothing of one, and shows no Owner fact', () => {
    const v = view(2, { patch: (j) => (j.owner = null) });
    expect(v.whoDecides).toBeNull();
    expect(v.facts.owner).toBeNull();
  });
  it('late review is amber with the days', () => {
    expect(view(2).facts.review?.chip).toEqual({ text: '7 days late', tone: 'amber' });
  });
  it('a source with no link has a name and a date and no link', () => {
    expect(view(4).facts.source?.link).toBeNull();
    expect(view(3).facts.source).toBeNull();
  });
  it('a source with a name and no date (the core says date: null) has a name, no date and no comma', () => {
    expect(view(20).facts.source).toEqual({ name: 'Chat with the dispatch group', link: null, date: null });
    expect(view(21).facts.source).toEqual({ name: 'Dispatch group notes', link: 'https://chat.example.test/c/21', date: null });
    expect(view(20).facts.checked).toBeTruthy();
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
  it('when the other page has no owner, or no source date, the words leave that part out', () => {
    const d = view(2, { patch: (j) => ((j.disagreements[0].page.owner = null), (j.disagreements[0].source_date = null)) }).disagreements[0]!;
    expect(d.body).toContain('check with Dov Pellegrin before you rely on it.');
    expect(d.other.owner).toBeNull();
    expect(nb(d.other.sources)).toBe('Checked Nov 17, 2026');
  });
  it('this page\'s source having no date leaves the date out of its line', () => {
    const d = view(2, { patch: (j) => (j.source = { text: 'Returns meeting', link: null, date: null }) }).disagreements[0]!;
    expect(nb(d.mine.sources)).toBe('Checked Sep 3, 2026');
    expect(nb(d.other.sources)).toBe('Source dated Nov 16, 2026, checked Nov 17, 2026');
  });
  it('an owner who is you is not told to check with yourself', () => {
    const d = view(2, { patch: (j) => (j.owner.is_me = true) }).disagreements[0]!;
    expect(d.body).toContain('check with Odette Marsh before you rely on it.');
    expect(d.mine.owner).toBe('Owner: You');
  });
  it('no disagreement, no panel', () => expect(view(1).disagreements).toEqual([]));
});
