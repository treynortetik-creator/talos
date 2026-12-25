import { describe, expect, it } from 'vitest';
import { ShapeError, parseMe, parsePage, parseStart } from '#lib/server/validate.ts'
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

describe('GET /api/pages/:id, as a page', () => {
  const page = (id: number, patch: (j: J) => void = () => {}) => {
    const j = clone(PAGES[P(id)]) as J;
    patch(j);
    return j;
  };
  it('refuses a wrong date, an owner that is not a person, a place that is not one, a review with no date; a missing owner is fine', () => {
    expect(pathOf(() => parsePage(page(2, (j) => (j.checked_date = 'yesterday'))))).toBe('page.checked_date');
    expect(pathOf(() => parsePage(page(2, (j) => (j.owner = 'Dov'))))).toBe('page.owner');
    expect(pathOf(() => parsePage(page(2, (j) => (j.place.kind = 'moon'))))).toBe('page.place.kind');
    expect(pathOf(() => parsePage(page(2, (j) => (j.review = { status: 'late' }))))).toBe('page.review.by');
    expect(pathOf(() => parsePage(page(2, (j) => (j.can = null))))).toBe('page.can');
    expect(parsePage(page(2, (j) => (j.owner = null))).owner).toBeNull();
  });
});
