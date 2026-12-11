import { describe, expect, it } from 'vitest';
import { ShapeError, firstWord, parseConflict, parseFieldErrors, parseMe, parsePage, parseSaved, parseStart } from '#lib/server/validate.ts';
import type { MineSetUp } from '#lib/server/types.ts';
import { ME_BODY, ME_STATES, PAGES, START, P } from '../mock/fixtures.ts';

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
  it('maps the person, the company, the first team, the zone and the count', () => {
    expect(parseMe(clone(ME_BODY))).toEqual({ person: { name: 'Tamsin Okafor', first: 'Tamsin', id: 'person-demo-4d21' }, company: 'Quillon Works', companyId: '00000000-0000-0000-0000-00000000c0c0', team: 'Dispatch', teamId: '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01', zone: 'Asia/Tokyo', zoneSet: true, reviewsWaiting: 3 });
  });
  it('reads a zone that is null as UTC, and says it was never set', () => {
    expect(parseMe(clone(ME_STATES.nozone))).toMatchObject({ zone: 'UTC', zoneSet: false });
  });
  it('takes the first team in the core\'s order, and none for a person in no team', () => {
    expect(parseMe(clone(ME_STATES.twoteams)).team).toBe('Dispatch');
    expect(parseMe(clone(ME_STATES.noteam)).team).toBe('');
  });
  it('keeps the first team\'s id and the company\'s id for the lists, and asks for no more than that (roles are the place\'s to say)', () => {
    expect(parseMe(clone(ME_STATES.atlas))).toMatchObject({ team: 'Atlas', teamId: '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01', company: 'Example Co', companyId: '00000000-0000-0000-0000-00000000c0c0' });
    expect(parseMe(clone(ME_STATES.noteam))).toMatchObject({ teamId: '' });
    expect(parseMe(clone(ME_STATES.twoteams))).toMatchObject({ team: 'Dispatch', teamId: '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01' });
    const me = (patch: J) => ({ ...clone(ME_BODY), ...patch });
    expect(() => parseMe(me({ company_role: undefined, teams: [{ id: 'x', name: 'y' }] }))).not.toThrow();
  });
  it('no company id is a wrong shape', () => {
    const me = (patch: J) => ({ ...clone(ME_BODY), ...patch });
    expect(pathOf(() => parseMe(me({ company: { name: 'x' } })))).toBe('me.company.id');
  });
  it('the first name is the first word of the display name, and nothing more is guessed', () => {
    expect(firstWord('Ana Maria Lopez')).toBe('Ana');
    expect(firstWord('  Ana ')).toBe('Ana');
    expect(firstWord('Cher')).toBe('Cher');
    expect(parseMe({ ...clone(ME_BODY), display_name: 'Zoë van der Berg' }).person.first).toBe('Zoë');
  });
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
  it('passes on nothing it does not know', () => expect(JSON.stringify(parseMe({ ...clone(ME_BODY), token: 'abc', settings: { x: 1 } }))).not.toContain('abc'));
});

describe('GET /api/start, as Mine: the welcome', () => {
  it('not_started is Welcome: the brief time, whether it runs, and the counts from `reading`', () => {
    expect(parseStart(clone(START.new))).toEqual({ setUp: false, now: expect.any(String), welcome: { briefTime: '06:37', briefEnabled: true, team: { name: 'Dispatch', pages: 14 }, company: { name: 'Quillon Works', pages: 86 }, minePages: null, mineFirst: null } });
  });
  it('the pages in Mine (mine.page_count) and the newest listed, kept when not started; a core without the field says null', () => {
    const w = parseStart(clone(START.newimported)) as { welcome: { minePages: number | null; mineFirst: { title: string } | null } };
    expect(w.welcome.minePages).toBe(12);
    expect(w.welcome.mineFirst?.title).toBe('Phone cover over the break');
    expect(parseStart(clone(START.newimportedone))).toMatchObject({ welcome: { minePages: 1, mineFirst: null } });
    expect(parseStart(clone(START.newzero))).toMatchObject({ welcome: { minePages: 0 } });
    expect(parseStart(clone(START.new))).toMatchObject({ welcome: { minePages: null, mineFirst: null } });
    expect(() => parseStart(start('newimported', (j) => (j.mine = { page_count: 'many' })))).toThrow();
    expect(() => parseStart(start('newimported', (j) => (j.mine = { page_count: -1 })))).toThrow();
    // a page in a shape we can't read only leaves the welcome card's link out: Mine still shows, with the count
    expect(parseStart(start('newimported', (j) => (j.recent_pages = [{ id: 7 }])))).toMatchObject({ welcome: { minePages: 12, mineFirst: null } });
  });
  it('a missing team or company line is simply absent', () => {
    expect(parseStart(clone(START.newnoteam))).toMatchObject({ welcome: { team: null, company: { pages: 86 } } });
    expect(parseStart(start('new', (j) => (j.reading = [])))).toMatchObject({ welcome: { team: null, company: null } });
  });
  it('the run is off by default: the welcome knows', () => expect(parseStart(clone(START.newoff))).toMatchObject({ welcome: { briefEnabled: false } }));
  it('in_progress and done are Mine', () => {
    expect(parseStart(clone(START.inprogress)).setUp).toBe(true);
    expect(parseStart(clone(START.arrived)).setUp).toBe(true);
  });
  it('an unknown setup state is not a shape', () => expect(pathOf(() => parseStart(start('arrived', (j) => (j.setup.state = 'half'))))).toBe('start.setup.state'));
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
  it('a source is working only when it arrived; a missing or partial one is not, and only "Signed out" has words of its own', () => {
    const m = setUp(start('partial'));
    expect(m.brief?.sources).toEqual([
      expect.objectContaining({ kind: 'mail', worked: true, reason: null }),
      expect.objectContaining({ kind: 'chat', worked: false, reason: 'other' }),
      expect.objectContaining({ kind: 'meetings', worked: false, reason: 'signed_out' }),
      expect.objectContaining({ kind: 'files', worked: false, reason: 'other' }),
    ]);
  });
  it('the note of a source that worked is not shown', () => expect(JSON.stringify(setUp(start()).brief?.sources)).not.toContain('Today and tomorrow'));
  it('unknown kinds and unknown parts are dropped, not an error', () => {
    const m = setUp(start('weird'));
    expect(m.brief?.sources.map((s) => s.kind)).toEqual(['mail', 'mail']);
    expect(m.brief?.parts).toEqual([{ part: 'needs', text: 'From a pigeon.', source: { kind: null, sender: null, at: null, link: null } }]);
    expect(JSON.stringify(m)).not.toContain('Not a part');
  });
  it('the brief\'s body, which is for the assistant, is never read', () => expect(JSON.stringify(setUp(start()))).not.toMatch(/pwned|Markdown for the assistant/));
  it('null is allowed where the contract says null', () => {
    const m = setUp(start('arrived', (j) => {
      j.latest_brief.run = null;
      j.latest_brief.arrived_at = null;
      j.latest_brief.parts.needs_you[0].link = null;
      j.brief_due.due_at = null;
    }));
    expect(m.brief).toMatchObject({ run: null, arrivedAt: null });
    expect(m.dueAt).toBeNull();
  });
  it('no brief at all is null', () => expect(setUp(start('none')).brief).toBeNull());
  it.each([
    ['a brief with a date that is not one', (j: J) => (j.latest_brief.date = '2026-12-8'), 'start.latest_brief.date'],
    ['is_today that is not a boolean', (j: J) => (j.latest_brief.is_today = 'true'), 'start.latest_brief.is_today'],
    ['a brief state we do not know', (j: J) => (j.latest_brief.state = 'ready'), 'start.latest_brief.state'],
    ['a source state we do not know', (j: J) => (j.latest_brief.sources[0].state = 'ok'), 'start.latest_brief.sources[0].state'],
    ['parts without a key', (j: J) => delete j.latest_brief.parts.due_48h, 'start.latest_brief.parts.due_48h'],
    ['a part that is null', (j: J) => (j.latest_brief.parts.today = null), 'start.latest_brief.parts.today'],
    ['a part text that is not text', (j: J) => (j.latest_brief.parts.today[0].text = 5), 'start.latest_brief.parts.today[0].text'],
    ['a status we do not know', (j: J) => (j.brief_due.status = 'sometime'), 'start.brief_due.status'],
    ['has_had_brief that is not a boolean', (j: J) => (j.brief_due.has_had_brief = 1), 'start.brief_due.has_had_brief'],
    ['a generated_at that is not an instant', (j: J) => (j.generated_at = 'now'), 'start.generated_at'],
  ])('refuses %s', (_n, patch, path) => expect(pathOf(() => parseStart(start('arrived', patch)))).toBe(path));
});

describe('GET /api/start, as Mine: items, reviews, suggestions, recent pages', () => {
  it('open items: a date only, the checkbox\'s true state, a source kind or none', () => {
    expect(setUp(start()).openItems).toEqual([
      { id: expect.any(String), text: 'Send holiday phone hours to Lucinda Varga', due: '2026-12-08', done: false, source: 'chat' },
      expect.objectContaining({ due: '2026-12-08', source: 'mail' }),
      expect.objectContaining({ due: '2026-12-09', source: null }),
    ]);
    expect(setUp(start('done')).openItems[0]?.done).toBe(true);
  });
  it('an item whose source is of a kind we have no words for says nothing of its source', () => {
    expect(setUp(start('arrived', (j) => (j.open_items.items[0].source = { kind: 'smoke-signal', link: null }))).openItems[0]?.source).toBeNull();
  });
  it('only the first 20 items are read, and the cut is told', () => {
    const m = setUp(start('huge'));
    expect(m.openItems).toHaveLength(20);
    expect(m.truncated).toBe(true);
    expect(setUp(start()).truncated).toBe(false);
  });
  it('reviews: the first 5, by who asked and when', () => {
    expect(setUp(start()).reviews).toEqual([
      { id: expect.any(String), title: 'Cracked pallets: who to call', suggester: { name: 'Lucinda Varga', first: 'Lucinda' }, sentAt: expect.any(String) },
      expect.anything(), expect.anything(),
    ]);
    const j = start('arrived', (x) => (x.reviews.items = Array.from({ length: 7 }, () => x.reviews.items[0])));
    expect(setUp(j).reviews).toHaveLength(5);
  });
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
  it('a suggestion for a page that is not there (a new page) has no page to link to', () => {
    const j = start('arrived', (x) => (x.suggestions.items[0].page = null));
    expect(setUp(j).suggestions[0]?.pageId).toBeNull();
  });
  it('recent pages, all changes', () => {
    expect(setUp(start()).recent).toEqual([
      { id: P(1), title: 'Phone cover over the break', place: 'mine', at: expect.any(String) },
      expect.objectContaining({ place: 'team' }),
      expect.objectContaining({ place: 'mine' }),
    ]);
    expect(setUp(start()).recent[0]).not.toHaveProperty('kind');
  });
  it('expired pages are read by nobody (not shown this slice)', () => expect(JSON.stringify(setUp(start()))).not.toContain('An old page'));
  it('a free text that tries to be markup is only a string', () => {
    const j = start('arrived', (x) => (x.suggestions.items[1].note = '<img src=x onerror=alert(1)> [x](javascript:alert(1))'));
    expect(setUp(j).suggestions[1]?.answer).toBe('<img src=x onerror=alert(1)> [x](javascript:alert(1))');
  });
  it.each([
    ['an item due on a day that is not one', (j: J) => (j.open_items.items[0].due = '2026-12-8'), 'start.open_items.items[0].due'],
    ['an impossible day', (j: J) => (j.open_items.items[0].due = '2026-02-30'), 'start.open_items.items[0].due'],
    ['a list that is null', (j: J) => (j.suggestions = null), 'start.suggestions'],
    ['items that is not a list', (j: J) => (j.reviews.items = {}), 'start.reviews.items'],
    ['a review whose proposer is not a person', (j: J) => (j.reviews.items[0].proposer = 'Lucinda'), 'start.reviews.items[0].proposer'],
    ['a proposal state we do not know', (j: J) => (j.suggestions.items[0].state = 'weird'), 'start.suggestions.items[0].state'],
    ['a recent page with no place', (j: J) => (j.recent_pages[0].place = null), 'start.recent_pages[0].place'],
    ['an item with no text', (j: J) => delete j.open_items.items[0].text, 'start.open_items.items[0].text'],
    ['a done flag that is not a boolean', (j: J) => (j.open_items.items[0].done = 'no'), 'start.open_items.items[0].done'],
  ])('refuses %s', (_n, patch, path) => expect(pathOf(() => parseStart(start('arrived', patch)))).toBe(path));
  it('an id that repeats is fine (lists are keyed by position)', () => expect(setUp(start('dupids')).reviews).toHaveLength(2));
  it('keeps only the fields it knows: what the core adds on its own is not passed on', () => {
    const j = start('arrived', (x) => {
      x.secretNote = 'abc';
      x.open_items.items[0].internal = 'def';
      x.latest_brief.hidden = 'ghi';
    });
    expect(JSON.stringify(parseStart(j))).not.toMatch(/abc|def|ghi/);
  });
  it('the message names only the field, never a value', () => expect(new ShapeError('start.open_items.items[0].due').message).toBe('shape: start.open_items.items[0].due'));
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
  it('reads the last change, who last saved it (for a conflict), and the pages that link here', () => {
    expect(parsePage(page(1))).toMatchObject({
      updatedAt: expect.any(String), updatedBy: { name: 'Tamsin Okafor', me: true },
      lastChange: { version: 3, at: expect.any(String), by: { name: 'Tamsin Okafor', me: true }, selfApproved: false },
      linkedFrom: [{ id: P(2), title: 'Weekend door cover', place: 'team', placeName: 'Dispatch' }, { id: P(3), title: 'Office calendar', place: 'company' }],
      linkedFromMore: false,
    });
    expect(parsePage(page(3)).lastChange?.selfApproved).toBe(true);
  });
  it('reads each disagreement: the other page, its one line, its dates, its owner (who may be missing)', () => {
    const d = parsePage(page(2)).disagreements;
    expect(d).toEqual([{ id: P(3), title: 'Returns policy', place: 'company', placeName: 'Quillon Works', owner: { name: 'Odette Marsh', first: 'Odette' }, oneLine: 'Unopened shelving: 45 days to send back.', sourceDate: '2026-11-16', checked: '2026-11-17' }]);
    expect(parsePage(page(2, (j) => (j.disagreements[0].page.owner = null))).disagreements[0]?.owner).toBeNull();
    expect(parsePage(page(15)).disagreements[0]?.sourceDate).toBeNull();
    expect(parsePage(page(1)).disagreements).toEqual([]);
  });
  it('reads the links list: each raw text and the page it opens; sends nothing the app does not know on', () => {
    const j = page(1, (x) => ((x.links = [{ raw: 'Weekend door cover', id: P(2), extra: 'zzz' }]), (x.secretNote = 'abc'), (x.deciders = [{ secret: 'def' }])));
    expect(parsePage(j).links).toEqual([{ raw: 'Weekend door cover', id: P(2) }]);
    expect(JSON.stringify(parsePage(j))).not.toMatch(/abc|def|zzz/);
    expect(parsePage(page(6)).links).toEqual([]);
  });
  it('refuses a links list that is not one, or an entry with no raw text or no id', () => {
    expect(pathOf(() => parsePage(page(1, (j) => delete j.links)))).toBe('page.links');
    expect(pathOf(() => parsePage(page(1, (j) => (j.links = 'x'))))).toBe('page.links');
    expect(pathOf(() => parsePage(page(1, (j) => (j.links = [{ id: P(2) }]))))).toBe('page.links[0].raw');
    expect(pathOf(() => parsePage(page(1, (j) => (j.links = [{ raw: 'a', id: 5 }]))))).toBe('page.links[0].id');
  });
  it('lets every page fixture through that the app can read', () => {
    for (const id of Object.keys(PAGES)) if (id !== P(13)) expect(() => parsePage(clone(PAGES[id])), id).not.toThrow();
  });
  it('a rule page cannot be edited here, whatever its can says (rules are read-only over REST)', () => {
    expect(parsePage(page(1, (j) => ((j.kind = 'rule'), (j.rule = { why: 'x', how_to_apply: 'y', status: 'active', hard: true })))).can.edit).toBe(false);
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
  it('reads the saved page and the time it was saved', () => {
    const body = { page: clone(PAGES[P(1)]), saved_at: '2026-12-08T01:41:00Z' };
    expect(parseSaved(body)).toMatchObject({ page: { id: P(1), version: 3 }, savedAt: '2026-12-08T01:41:00Z' });
    expect(pathOf(() => parseSaved({ page: clone(PAGES[P(1)]), saved_at: 'soon' }))).toBe('saved.saved_at');
  });
  it('reads a conflict: the version now, and the page now with who saved it and when', () => {
    const body = { error: { code: 'version_conflict', message: 'x', current_version: 5, current: clone(PAGES[P(1)]) } };
    expect(parseConflict(body)).toMatchObject({ version: 5, page: { id: P(1), updatedBy: { name: 'Tamsin Okafor' } } });
    expect(parseConflict(undefined)).toBeNull();
    expect(parseConflict({ error: { code: 'version_conflict' } })).toBeNull();
    expect(parseConflict({ error: { current_version: 'five', current: {} } })).toBeNull();
  });
  it('reads which fields were refused, by the API\'s field names and codes', () => {
    const body = { error: { code: 'validation_failed', message: 'x', fields: [{ field: 'title', code: 'required', message: 'a' }, { field: 'source.link', code: 'bad_format', message: 'b' }, { field: 'review_by', code: 'bad_format', message: 'c' }, { field: 'body', code: 'too_long', message: 'd' }, { field: 'whatever', code: 'wild', message: 'e' }] } };
    expect(parseFieldErrors(body)).toEqual({ title: 'required', sourceLink: 'bad_format', reviewBy: 'bad_format', body: 'too_long', other: 'bad_format' });
    expect(parseFieldErrors(undefined)).toEqual({});
    expect(parseFieldErrors({ error: { fields: 'no' } })).toEqual({});
  });
});
