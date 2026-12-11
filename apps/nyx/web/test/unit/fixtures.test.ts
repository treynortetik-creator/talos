import { describe, expect, it } from 'vitest';
import { briefView, mineView, pastBriefView } from '#lib/mine.ts';
import { pageView } from '#lib/pageview.ts';
import { PATHS } from '#lib/server/paths.ts';
import { parseApiBrief, parseBriefDay, parseMe, parsePage, parseSetupStatus, parseStart } from '#lib/server/validate.ts';
import type { Page } from '#lib/server/types.ts';
import { B, BAD_SETUP, BRIEFS, BRIEF_ON, DEFAULT_STATE, FORBIDDEN, ME_STATES, MISSING, P, PAGES, SETUP, START, ZONE, answer } from '../mock/fixtures.ts';

const keys = (o: object): string[] => Object.keys(o).sort();
const PAGE_KEYS = ['aliases', 'body', 'body_format', 'can', 'checked_date', 'created_at', 'deciders', 'disagreements', 'id', 'kind', 'last_change', 'linked_from', 'linked_from_more', 'links', 'one_line', 'open_proposals', 'owner', 'place', 'review', 'rule', 'section', 'source', 'status', 'title', 'updated_at', 'updated_by', 'version'];
const ME_KEYS = ['company', 'company_role', 'display_name', 'id', 'reviews_waiting', 'settings', 'teams', 'time_zone', 'time_zone_set'];
const START_KEYS = ['brief_due', 'expired_pages', 'generated_at', 'latest_brief', 'open_items', 'reading', 'recent_pages', 'reviews', 'setup', 'suggestions'];
const WRONG = /^(baddue|nullsug|badstate|noparts|dupids)$/; // answers the app must refuse (dupids is fine: ids may repeat)

describe('the mock core, against what the app reads', () => {
  it.each(Object.keys(ME_STATES).filter((n) => n !== 'badzone'))('/api/me state "%s" has the contract\'s keys and every one is read by the parser', (name) => {
    const a = answer(PATHS.me, { ...DEFAULT_STATE, shell: name });
    expect(a.status).toBe(200);
    const body = JSON.parse(JSON.stringify(a.body)) as object;
    expect(keys(body)).toEqual(ME_KEYS);
    expect(() => parseMe(body)).not.toThrow();
  });
  it('/api/me with a zone that is not one is refused by the parser', () => {
    expect(() => parseMe(ME_STATES.badzone)).toThrow();
  });

  it.each(Object.keys(START).filter((n) => !WRONG.test(n)))('/api/start state "%s" has the contract\'s keys, survives the wire, parses and reads into a view', (name) => {
    const a = answer(PATHS.start, { ...DEFAULT_STATE, mine: name });
    const raw = JSON.parse(JSON.stringify(a.body)) as object;
    // `mine` ({ page_count }) is the core's newer field: a state either has it or does not
    expect(keys(raw).filter((k) => k !== 'mine')).toEqual(START_KEYS);
    const m = parseStart(raw);
    if (m.setUp) {
      expect(() => briefView(m, ZONE)).not.toThrow();
      expect(() => mineView(m, ZONE)).not.toThrow();
      expect(() => mineView(m, ZONE, { dated: true })).not.toThrow();
    }
  });
  it.each(Object.keys(START).filter((n) => WRONG.test(n) && n !== 'dupids'))('the wrong answer "%s" is refused by the parser', (name) => {
    expect(() => parseStart(JSON.parse(JSON.stringify(START[name])))).toThrow();
  });

  it('a brief has exactly the contract\'s keys, and each source and part item too', () => {
    const b = (START.arrived as { latest_brief: Record<string, unknown> }).latest_brief as { sources: object[]; parts: Record<string, object[]> };
    expect(keys(b)).toEqual(['arrived_at', 'body', 'date', 'due_at', 'id', 'is_today', 'opened_at', 'parts', 'run', 'sources', 'state', 'title']);
    expect(keys(b.sources[0]!)).toEqual(['kind', 'name', 'note', 'read_up_to', 'state']);
    expect(keys(b.parts)).toEqual(['changed', 'due_48h', 'needs_you', 'today']);
    expect(keys(b.parts.needs_you![0]!)).toEqual(['at', 'link', 'sender', 'source_kind', 'text']);
  });

  it.each(Object.keys(PAGES).filter((id) => id !== P(13)))('page %s has the fields of the Page type and reads into a view', (id) => {
    const p = JSON.parse(JSON.stringify(answer(PATHS.page(id), DEFAULT_STATE).body)) as Record<string, unknown>;
    expect(keys(p)).toEqual(PAGE_KEYS);
    expect(() => pageView(parsePage(p), ZONE, true, true)).not.toThrow();
    expect(keys(p.last_change as object)).toEqual(['at', 'by', 'self_approved', 'version']);
  });

  it('answers a missing page 404, a forbidden one 403, and anything unknown 404, all in the contract\'s error shape', () => {
    expect(answer(PATHS.page(MISSING), DEFAULT_STATE).status).toBe(404);
    expect(answer(PATHS.page(FORBIDDEN), DEFAULT_STATE).status).toBe(403);
    const x = answer('/api/else', DEFAULT_STATE);
    expect(x.status).toBe(404);
    expect(keys((x.body as { error: object }).error)).toEqual(['code', 'message']);
  });

  it.each(Object.keys(SETUP).filter((n) => !(n in BAD_SETUP)))('set-up state "%s" is the core\'s own shape, survives the wire and is read by the parser', (name) => {
    const a = answer(PATHS.setupStatus, { ...DEFAULT_STATE, setup: name });
    expect(a.status).toBe(200);
    const raw = JSON.parse(JSON.stringify(a.body)) as Record<string, unknown>;
    expect(raw).toEqual(SETUP[name]);
    expect(keys(raw)).toEqual(['answered', 'brief', 'connect', 'connection', 'current_question', 'done', 'done_at', 'first_pages', 'last_activity_at', 'missing_required', 'questions', 'quiet_minutes', 'sources', 'state', 'total']);
    expect(parseSetupStatus(raw).questions).toHaveLength(6);
  });

  it('answers a set-up state it does not know 404, and the failing ones with their codes', () => {
    expect(answer(PATHS.setupStatus, { ...DEFAULT_STATE, setup: 'nope' }).status).toBe(404);
    for (const [setup, status] of [['signedout', 401], ['forbidden', 403], ['failed', 500], ['unreachable', 503], ['notready', 404]] as const) expect(answer(PATHS.setupStatus, { ...DEFAULT_STATE, setup }).status).toBe(status);
  });

  it('serves a day\'s brief as a list of at most one, and a brief by id, in the core\'s shape; the good ones read into a view', () => {
    for (const [day, id] of Object.entries(BRIEF_ON)) {
      const list = answer('/api/briefs', DEFAULT_STATE, `?date=${day}`).body as { items: unknown[] };
      expect(list.items, day).toHaveLength(1);
      expect(parseBriefDay(JSON.parse(JSON.stringify(list)))).toEqual({ id, date: JSON.parse(JSON.stringify((BRIEFS[id] as { date: string }))).date });
    }
    expect((answer('/api/briefs', DEFAULT_STATE, '?date=2026-12-06').body as { items: unknown[] }).items).toEqual([]);
    for (const id of [B(1), B(2), B(3), B(5), B(6)]) expect(() => pastBriefView(parseApiBrief(JSON.parse(JSON.stringify(answer(PATHS.brief(id), DEFAULT_STATE).body))), ZONE), id).not.toThrow();
    expect(answer(PATHS.brief(B(99)), DEFAULT_STATE).status).toBe(404);
    expect(answer('/api/briefs', { ...DEFAULT_STATE, briefs: 'signedout' }, '?date=2026-12-07').status).toBe(401);
    expect(answer(PATHS.brief(B(1)), { ...DEFAULT_STATE, briefs: 'failed' }).status).toBe(500);
  });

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
