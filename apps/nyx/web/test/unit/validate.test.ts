import { describe, expect, it } from 'vitest';
import { ShapeError, parseConflict, parseMe, parsePage, parseStart } from '#lib/server/validate.ts';
import type { MineSetUp } from '#lib/server/types.ts';
import { ME_BODY, PAGES, START, P } from '../mock/fixtures.ts';

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const pathOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof ShapeError) return e.path;
    throw e;
  }
  return 'no error';
};
const start = (name = 'arrived', patch: (j: J) => void = () => {}): J => {
  const j = clone(START[name]) as J;
  patch(j);
  return j;
};
const setUp = (j: J): MineSetUp => parseStart(j) as MineSetUp;

describe('GET /api/me, as the shell', () => {
  it('refuses what is not the shape, naming the field and nothing else', () => {
    const me = (patch: J) => ({ ...clone(ME_BODY), ...patch });
    expect(pathOf(() => parseMe(me({ time_zone: 'Nowhere/Land' })))).toBe('me.time_zone');
    expect(pathOf(() => parseMe(me({ time_zone: '' })))).toBe('me.time_zone');
    expect(pathOf(() => parseMe(me({ time_zone_set: 'yes' })))).toBe('me.time_zone_set');
    expect(pathOf(() => parseMe(me({ reviews_waiting: -1 })))).toBe('me.reviews_waiting');
    expect(pathOf(() => parseMe(me({ reviews_waiting: 1.5 })))).toBe('me.reviews_waiting');
    expect(pathOf(() => parseMe(me({ id: '' })))).toBe('me.id');
    expect(pathOf(() => parseMe(me({ display_name: '   ' })))).toBe('me.display_name');
    expect(pathOf(() => parseMe(me({ company: null })))).toBe('me.company');
    expect(pathOf(() => parseMe(me({ teams: null })))).toBe('me.teams');
    expect(pathOf(() => parseMe(me({ teams: [{ id: 'x' }] })))).toBe('me.teams[0].name');
    expect(pathOf(() => parseMe(null))).toBe('me');
  });
});

describe('GET /api/start, as Mine: the brief and its parts', () => {
  it('maps a brief: today by the core\'s word, its state, its run, its parts in four names', () => {
    const m = setUp(start());
    expect(m.status).toBe('arrived');
    expect(m.hasHadBrief).toBe(true);
    expect(m.brief).toMatchObject({ date: '2026-12-08', isToday: true, state: 'partial', run: expect.objectContaining({ start: expect.any(String) }) });
    expect(m.brief?.parts.map((p) => p.part)).toEqual(['needs', 'needs', 'today', 'today', 'changed', 'due']);
    expect(m.brief?.parts[0]?.source).toMatchObject({ kind: 'mail', sender: null });
    expect(m.brief?.parts[2]?.source).toBeNull();
  });
});

describe('GET /api/start, as Mine: items, reviews, suggestions, recent pages', () => {
  it('suggestions: merged is approved, changes_requested a question, rejected is rejected, expired is expired; open and withdrawn are not outcomes', () => {
    const s = setUp(start()).suggestions;
    expect(s.map((x) => [x.title, x.state, x.by?.first, x.answer])).toEqual([
      ['Freight times', 'approved', 'Odette', null],
      ['Guarantee wording', 'question', 'Odette', 'Does this cover display models?'],
      ['Closing days', 'rejected', 'Dov', 'Already on the calendar page.'],
    ]);
    const e = setUp(start('expired')).suggestions;
    expect(e.map((x) => [x.title, x.state, x.by?.name ?? null, x.pageId])).toEqual([['Weekend door cover', 'expired', 'Odette Marsh', P(2)], ['A new page nobody read', 'expired', null, null]]);
    expect(e[0]?.on).toBe(START.expired && (START.expired as J).suggestions.items[0].expires_at);
  });
  it('a question with no one who decided is asked by the reviewer; an outcome nobody decided is not worded, so it is left out', () => {
    const j = start('arrived', (x) => (x.suggestions.items[1].decided_by = null));
    expect(setUp(j).suggestions[1]).toMatchObject({ state: 'question', by: { first: 'Odette' } });
    const k = start('arrived', (x) => (x.suggestions.items[0].decided_by = null));
    expect(setUp(k).suggestions.map((x) => x.title)).toEqual(['Guarantee wording', 'Closing days']);
  });
});

describe('GET /api/pages/:id, as a page', () => {
  const page = (id: number, patch: (j: J) => void = () => {}) => {
    const j = clone(PAGES[P(id)]) as J;
    patch(j);
    return j;
  };
  it('reads the API page: title, one line, body, the place with its name, the owner, the source, the dates, the version', () => {
    expect(parsePage(page(1))).toMatchObject({
      id: P(1), title: 'Phone cover over the break', place: 'mine', placeName: 'Mine', version: 3, checked: '2026-12-08',
      owner: { name: 'Tamsin Okafor', first: 'Tamsin', me: true },
      source: { name: 'Chat with Lucinda Varga', link: 'https://chat.example.test/c/9', date: '2026-12-07' },
      review: { by: '2027-01-04', status: 'ok', daysLeft: 27 },
      can: { edit: true, propose: false, decide: false, check: true },
    });
    expect(parsePage(page(1)).body).toContain('Phones stay open');
    expect(parsePage(page(2))).toMatchObject({ place: 'team', placeName: 'Dispatch', owner: { name: 'Dov Pellegrin', me: false }, review: { status: 'late', daysLeft: -7 }, can: { propose: true, edit: false } });
    expect(parsePage(page(3))).toMatchObject({ place: 'company', placeName: 'Quillon Works', source: null });
    expect(parsePage(page(6))).toMatchObject({ source: null, review: null });
  });
  it('reads the links list: each raw text and the page it opens; sends nothing the app does not know on', () => {
    const j = page(1, (x) => ((x.links = [{ raw: 'Weekend door cover', id: P(2), extra: 'zzz' }]), (x.secretNote = 'abc'), (x.deciders = [{ secret: 'def' }])));
    expect(parsePage(j).links).toEqual([{ raw: 'Weekend door cover', id: P(2) }]);
    expect(JSON.stringify(parsePage(j))).not.toMatch(/abc|def|zzz/);
    expect(parsePage(page(6)).links).toEqual([]);
  });
  it('refuses a wrong date, an owner that is not a person, a place that is not one, a review with no date; a missing owner is fine', () => {
    expect(pathOf(() => parsePage(page(2, (j) => (j.checked_date = 'yesterday'))))).toBe('page.checked_date');
    expect(pathOf(() => parsePage(page(2, (j) => (j.owner = 'Dov'))))).toBe('page.owner');
    expect(pathOf(() => parsePage(page(2, (j) => (j.place.kind = 'moon'))))).toBe('page.place.kind');
    expect(pathOf(() => parsePage(page(2, (j) => (j.review = { status: 'late' }))))).toBe('page.review.by');
    expect(pathOf(() => parsePage(page(2, (j) => (j.can = null))))).toBe('page.can');
    expect(parsePage(page(2, (j) => (j.owner = null))).owner).toBeNull();
  });
  it('cuts what is longer than we show, and says so', () => {
    const huge = parsePage(page(2, (j) => (j.body = 'a'.repeat(2_500_000))));
    expect(huge.body.length).toBeGreaterThan(1_000_000);
    expect(huge.body.length).toBeLessThan(1_000_100);
    expect(parsePage(page(2, (j) => (j.title = ''))).title).toBe('');
    expect(parsePage(page(2, (j) => (j.title = 'a'.repeat(5_000)))).truncated).toBe(true);
  });
});

describe('what the core answers to a save (PUT /api/pages/:id)', () => {
  it('reads a conflict: the version now, and the page now with who saved it and when', () => {
    const body = { error: { code: 'version_conflict', message: 'x', current_version: 5, current: clone(PAGES[P(1)]) } };
    expect(parseConflict(body)).toMatchObject({ version: 5, page: { id: P(1), updatedBy: { name: 'Tamsin Okafor' } } });
    expect(parseConflict(undefined)).toBeNull();
    expect(parseConflict({ error: { code: 'version_conflict' } })).toBeNull();
    expect(parseConflict({ error: { current_version: 'five', current: {} } })).toBeNull();
  });
});
