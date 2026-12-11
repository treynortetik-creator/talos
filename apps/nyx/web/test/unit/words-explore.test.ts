import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXPLORE_WORDS } from '#lib/words-explore.ts';
import { W } from '#lib/words.ts';

/** Every string the Explore screens can say, with the functions called on sample values. */
const strings = (v: unknown, out: string[] = []): string[] => {
  if (typeof v === 'string') out.push(v);
  else if (typeof v === 'function') strings((v as (...a: unknown[]) => unknown)(1, 2, 3, 'x'), out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
  return out;
};

describe('the words of Explore', () => {
  it('are in W, and the nav says Explore', () => {
    expect(W.explore).toBe(EXPLORE_WORDS);
    expect(W.nav.explore).toBe('Explore');
    expect(W.titles.explore).toBe('Explore');
  });
  it('count pages with the singular', () => {
    expect([EXPLORE_WORDS.pages(0), EXPLORE_WORDS.pages(1), EXPLORE_WORDS.pages(2)]).toEqual(['0 pages', '1 page', '2 pages']);
  });
  it('say the pages-and-links summary with singular and plural, and when only some pages are drawn', () => {
    const w = EXPLORE_WORDS;
    expect([w.meta(1, 1, 1), w.meta(5, 5, 0), w.meta(2, 2, 2), w.meta(3, 10, 4), w.meta(1, 12, 1)]).toEqual(['1 page, 1 link', '5 pages, 0 links', '2 pages, 2 links', '3 of 10 pages, 4 links', '1 of 12 pages, 1 link']);
    expect(w.truncated(3, 10)).toBe('Showing 3 of 10 pages: the ones with the most links.');
    expect([w.links(0), w.links(1), w.links(7)]).toEqual(['0 links', '1 link', '7 links']);
  });
  it('say what went wrong in the core\'s own plain words, and what to do', () => {
    const w = EXPLORE_WORDS;
    expect(w.graphSlow).toBe('Try again in a moment.');
    expect(w.graphFailed).toBe("Couldn't draw the graph. Try again.");
    expect(w.tooMany).toBe('There are too many pages to draw here. The list has all of them.');
    expect([w.retry, w.seeList, w.seeGraph, w.backToList]).toEqual(['Try again', 'See the list', 'See these pages as a graph', 'Back to the list']);
  });
  it('name no library or product', () => {
    const forbidden = /three|3d-force|d3|webgl|force graph/i;
    for (const s of strings(EXPLORE_WORDS)) expect(s, s).not.toMatch(forbidden);
  });
  it('are plain: no jargon word for a page or a link', () => {
    for (const s of strings(EXPLORE_WORDS)) expect(s, s).not.toMatch(/\b(node|nodes|edge|edges|vertex|vertices)\b/i);
  });
  it('are written once, in the one file', () => {
    const text = readFileSync('src/lib/words-explore.ts', 'utf8');
    expect(text).toMatch(/export const EXPLORE_WORDS/);
  });
});

describe('what is said aloud and drawn about the graph', () => {
  const w = EXPLORE_WORDS;
  it('says the pages and links, and how many are in each place, with the singular', () => {
    expect(w.say.loaded(15, 13, 5, 7, 3)).toBe('15 pages and 13 links. 5 in Mine, 7 in My team, 3 in Company.');
    expect(w.say.loaded(1, 1, 1, 0, 0)).toBe('1 page and 1 link. 1 in Mine, 0 in My team, 0 in Company.');
  });
  it('says the chosen page, where it is and how it links', () => {
    expect(w.say.chosen('Refund limits', 'My team', 2, 1)).toBe('Refund limits, a page in My team. Links to 2 pages. Linked from 1 page.');
    expect(w.say.none).toBe('No page chosen.');
  });
  it('says a place hidden or shown, and what matches', () => {
    expect(w.say.hidden('Mine', 10)).toBe('Mine hidden. 10 pages shown.');
    expect(w.say.shown('Mine', 1)).toBe('Mine shown. 1 page shown.');
    expect([w.say.matches(0), w.say.matches(1), w.say.matches(4)]).toEqual(['No page matches.', '1 page match.', '4 pages match.']);
  });
  it('says the drawing\'s own words', () => {
    expect([w.drawing, w.stillDrawing]).toEqual(['Drawing your pages', 'Still drawing your pages']);
    expect(w.canvasLabel).toBe('Your pages as a 3D graph. Drag to turn it, scroll or pinch to zoom, choose a page to see what it links to. The same pages are in the list.');
    expect(w.noWebgl).toBe("This browser can't draw the graph. The list has the same pages and links.");
    expect(w.keyHelp).toBe('Arrow keys move between linked pages. Enter opens the page. Plus and minus zoom. Escape closes.');
    expect(w.moreNotDrawn(3)).toBe('3 more not drawn.');
  });
});
