import { describe, expect, it } from 'vitest';
import { parseVersionList, parseVersionView } from '#lib/server/validate-history.ts';
import { parseProposalView, parseDiff } from '#lib/server/validate-reviews.ts';
import { ShapeError, parsePage } from '#lib/server/validate.ts';
import { parseHistoryFlag } from '#lib/server/config.ts';
import { CoreError } from '#lib/server/core.ts';
import { act } from '#lib/server/proposalact.ts';
import { PATHS } from '#lib/server/paths.ts';
import { PAGES } from '../mock/fixtures.ts';
import { H, bringBackAnswer, reviewAfterBringBack, resetHistory, versionAnswer, versionsAnswer } from '../mock/history.ts';
import { read, resetReviews } from '../mock/reviews.ts';

// The mock core answers in the shape the web app was given: its answers are what these parsers are read from, so a change of shape is one change here and in validate-history.ts.
const pages = () => structuredClone(PAGES) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const list = (id: string, q = '', shell = 'default') => versionsAnswer(id, new URLSearchParams(q), shell, pages()).body as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const one = (id: string, n: string, q = '', shell = 'default') => versionAnswer(id, n, new URLSearchParams(q), shell, pages()).body as any; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('the list of versions', () => {
  it('is read whole: the current version, the total, each row newest first, what happened, who and what changed', () => {
    resetHistory();
    const l = parseVersionList(list(H.mine), { first: true });
    expect(l.currentVersion).toBe(6);
    expect(l.total).toBe(6);
    expect(l.items.map((r) => r.version)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(l.nextCursor).toBeNull();
    expect(l.items[0]).toMatchObject({ kind: 'edit', via: 'web', summary: 'Added a line about Hana', by: { name: 'Tamsin Okafor', me: true }, suggestedBy: null, approvedBy: null, selfApproved: false, broughtBackFrom: null, whatChanged: { fields: ['body'], addedLines: 1, removedLines: 0 } });
    // the fifth brought the second back, and says when the second was made
    expect(l.items[1]).toMatchObject({ kind: 'bring_back', broughtBackFrom: { version: 2, at: expect.stringMatching(/Z$/) } });
    // what the person's Claude did says so
    expect(l.items[2]).toMatchObject({ via: 'claude', summary: 'Added a quote from chat' });
  });
  it('a check comes from the audit: it has no version and no what_changed, and sits in the list where it happened', () => {
    const l = parseVersionList(list(H.team, '', 'atlas'), { first: true });
    expect(l.total).toBe(6);
    expect(l.items.map((r) => r.version)).toEqual([5, 4, 3, null, 2, 1]);
    expect(l.items[3]).toMatchObject({ version: null, kind: 'check', summary: 'Checked, no changes', by: { name: 'Alex Example' } });
    expect(l.items[3]).not.toHaveProperty('whatChanged');
    // the core sends the fields of a version on a check too: present, and null (false for self_approved), never left out
    expect(list(H.team, '', 'atlas').items[3]).toMatchObject({ what_changed: null, suggested_by: null, approved_by: null, self_approved: false, brought_back_from: null });
    for (const k of ['what_changed', 'suggested_by', 'approved_by', 'self_approved', 'brought_back_from']) expect(list(H.team, '', 'atlas').items[3], k).toHaveProperty(k);
  });
  it('a check with a field left out, or with a value in one of them, is a wrong shape', () => {
    const good = list(H.team, '', 'atlas');
    const bad = (f: (c: any) => void) => { const b = structuredClone(good); f(b.items[3]); return () => parseVersionList(b, { first: true }); }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(bad(() => {})).not.toThrow();
    for (const k of ['what_changed', 'suggested_by', 'approved_by', 'self_approved', 'brought_back_from']) expect(bad((c) => delete c[k]), `${k} left out`).toThrow(ShapeError);
    expect(bad((c) => (c.what_changed = { fields: [], added_lines: 0, removed_lines: 0 }))).toThrow(ShapeError);
    expect(bad((c) => (c.self_approved = true))).toThrow(ShapeError);
    expect(bad((c) => (c.suggested_by = good.items[0].by))).toThrow(ShapeError);
    expect(bad((c) => (c.approved_by = good.items[0].by))).toThrow(ShapeError);
    expect(bad((c) => (c.brought_back_from = { version: 1, at: c.at }))).toThrow(ShapeError);
  });
  it('an old row has no via and no by (null), and so does an old check; both must still be there', () => {
    const l = parseVersionList(list(H.old), { first: true });
    expect(l.items.map((r) => r.version)).toEqual([3, null, 2, 1]);
    expect(l.items[0]).toMatchObject({ via: 'web', by: { me: true } });
    expect(l.items[1]).toMatchObject({ kind: 'check', via: null, by: null });
    expect(l.items[2]).toMatchObject({ version: 2, via: null, by: null, kind: 'edit' });
    expect(l.items[3]).toMatchObject({ version: 1, via: null, by: null, kind: 'create' });
    const good = list(H.old);
    const bad = (i: number, f: (c: any) => void) => { const b = structuredClone(good); f(b.items[i]); return () => parseVersionList(b, { first: true }); }; // eslint-disable-line @typescript-eslint/no-explicit-any
    for (const i of [1, 2]) {
      expect(bad(i, (c) => delete c.via)).toThrow(ShapeError);
      expect(bad(i, (c) => delete c.by)).toThrow(ShapeError);
      expect(bad(i, (c) => (c.via = 'carrier pigeon'))).toThrow(ShapeError);
    }
  });
  it('version 1 of a page that began as a suggestion is a create through a proposal, with who suggested and who approved', () => {
    const l = parseVersionList(list(H.suggested, '', 'atlas'), { first: true });
    expect(l.items.at(-1)).toMatchObject({ version: 1, kind: 'create', via: 'proposal', by: { name: 'Ana' }, suggestedBy: { name: 'Ben' }, approvedBy: { name: 'Ana' }, selfApproved: false });
  });
  it('the real summaries are read as they come', () => {
    const l = parseVersionList(list(H.restored), { first: true });
    expect(l.items.map((r) => [r.kind, r.summary])).toEqual([['restore', 'Brought the page back from Deleted'], ['edit', 'Deleted the page'], ['edit', 'Changed the title and 2 lines of the body'], ['create', 'Wrote the first version']]);
    expect(parseVersionList(list(H.mine)).items[1]).toMatchObject({ kind: 'bring_back', summary: 'Brought back version 2' });
  });
  it('a shared page says who suggested and who approved, and a self-approved one; the merge is the approver\'s version', () => {
    const l = parseVersionList(list(H.team, '', 'atlas'), { first: true });
    expect(l.items[0]).toMatchObject({ version: 5, kind: 'merge', via: 'proposal', by: { name: 'Ana', me: true }, suggestedBy: { name: 'Ben', me: false }, approvedBy: { name: 'Ana', me: true }, selfApproved: false });
    expect(l.items[1]).toMatchObject({ version: 4, suggestedBy: { me: true }, approvedBy: { me: true }, selfApproved: true });
    // who "me" is depends on who is asking
    expect(parseVersionList(list(H.team, '', 'atlasmember')).items[0]).toMatchObject({ suggestedBy: { name: 'Ben', me: true }, approvedBy: { name: 'Ana', me: false } });
  });
  it('a long list comes in parts, by the cursor, with none missing and none twice, and the total says how many there are', () => {
    const first = parseVersionList(list(H.long, 'limit=25'), { first: true });
    expect(first.total).toBe(60);
    expect(first.items.map((r) => r.version)).toEqual(Array.from({ length: 25 }, (_, i) => 60 - i));
    expect(first.nextCursor).not.toBeNull();
    const second = parseVersionList(list(H.long, `limit=25&cursor=${first.nextCursor}`));
    expect(second.items[0]?.version).toBe(35);
    const third = parseVersionList(list(H.long, `limit=25&cursor=${second.nextCursor}`));
    expect(third.items.map((r) => r.version)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(third.nextCursor).toBeNull();
    expect(versionsAnswer(H.long, new URLSearchParams('cursor=nope'), 'default', pages()).status).toBe(400);
  });
  it('refuses a wrong shape, naming the field and never its value', () => {
    const good = list(H.team, '', 'atlas');
    const bad = (f: (b: any) => void, o: { first?: boolean } = { first: true }) => { const b = structuredClone(good); f(b); return () => parseVersionList(b, o); }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(bad((b) => (b.items = 'many'))).toThrow(ShapeError);
    expect(bad((b) => (b.current_version = 0))).toThrow(ShapeError);
    expect(bad((b) => delete b.total)).toThrow(ShapeError);
    expect(bad((b) => (b.total = 2))).toThrow(ShapeError); // (fewer than the rows given)
    expect(bad((b) => (b.items[0].at = 'yesterday'))).toThrow(ShapeError);
    expect(bad((b) => delete b.items[0].by)).toThrow(ShapeError);
    expect(bad((b) => delete b.items[0].summary)).toThrow(ShapeError);
    expect(bad((b) => (b.items[0].summary = 5))).toThrow(ShapeError);
    expect(bad((b) => (b.items[0].via = 'carrier pigeon'))).toThrow(ShapeError);
    expect(bad((b) => (b.items[0].kind = 'mystery'))).toThrow(ShapeError);
    expect(bad((b) => (b.items[0].kind = 'check'))).toThrow(ShapeError); // (a version is never a check)
    expect(bad((b) => (b.items[3].kind = 'edit'))).toThrow(ShapeError); // (a check has no version, and nothing else has none)
    expect(bad((b) => delete b.items[0].what_changed)).toThrow(ShapeError);
    expect(bad((b) => (b.items[0].what_changed.fields = [1]))).toThrow(ShapeError);
    expect(bad((b) => (b.items[0].self_approved = 'no'))).toThrow(ShapeError);
    expect(bad((b) => (b.items[0].brought_back_from = 2))).toThrow(ShapeError); // (v1 shape: a number)
    expect(bad((b) => (b.items[0].brought_back_from = { version: 5, at: b.items[0].at }))).toThrow(ShapeError); // (a version cannot bring back itself)
    expect(bad((b) => (b.items[0].brought_back_from = { version: 2, at: 'x' }))).toThrow(ShapeError);
    expect(bad((b) => (b.next_cursor = 'not a cursor!'))).toThrow(ShapeError);
    expect(bad((b) => b.items.reverse())).toThrow(ShapeError); // (newest first, or it is not the list)
    expect(bad((b) => (b.items[1].version = b.items[0].version))).toThrow(ShapeError);
    // the first part of the list starts with the page's own version, checks aside; a later part does not have to
    expect(bad((b) => (b.current_version = 9))).toThrow(ShapeError);
    expect(bad((b) => (b.current_version = 9), { first: false })).not.toThrow();
    expect(bad((b) => { b.items.unshift(b.items[3]); b.total = 7; })).not.toThrow(); // (a check before the newest version is fine)
    try {
      bad((b) => (b.items[0].what_changed.fields = ['x', 7]))();
    } catch (e) {
      expect((e as Error).message).not.toContain('secret');
    }
  });
  it('the address asks for the part of the list it is given, and a version with or without a comparison', () => {
    expect(PATHS.versions('p', 25, null)).toBe('/api/pages/p/versions?limit=25');
    expect(PATHS.versions('p', 25, 'abc_-')).toBe('/api/pages/p/versions?limit=25&cursor=abc_-');
    expect(PATHS.version('p', 3)).toBe('/api/pages/p/versions/3');
    expect(PATHS.version('p', 3, 5)).toBe('/api/pages/p/versions/3?compare=5');
    expect(PATHS.bringBack('p', 3)).toBe('/api/pages/p/versions/3/bring-back');
  });
});

describe('one version, and its change against the page now', () => {
  it('is read whole, with the diff as the proposals have it', () => {
    resetHistory();
    const v = parseVersionView(one(H.mine, '2'));
    expect(v.version).toMatchObject({ version: 2, title: 'Holiday phone hours', aliases: [], source: { text: 'Chat with the dispatch group', link: null, date: '2026-11-02' }, reviewBy: '2027-03-01', checkedDate: '2026-11-02' });
    expect(v.version.body).toContain('Nobody covers December 25');
    expect(v.diffText).toContain('@@');
    expect(v.diffText).toContain('+Hana is away on January 2.');
    expect(v.fields).toEqual([]);
  });
  it('the diff of a version is the proposal diff code: one parser reads both', () => {
    const body = one(H.mine, '3');
    expect(body.diff.fields.map((f: any) => f.field)).toEqual(['title']); // eslint-disable-line @typescript-eslint/no-explicit-any
    const d = parseDiff(body.diff, 'x', true);
    expect(d.fields).toEqual([{ field: 'title', before: 'Phone cover over the break', after: 'Holiday phone hours' }]);
    // a proposal's own view reads the same object (its source is told on its own line, so left out of the field list)
    resetReviews('default');
    const p = read('e41b6f08-2d77-4c53-b9a0-3f1d8a6c7001', new URLSearchParams(), { PUBLIC: 'x', write: 'ok', shell: 'atlasmember', pages: pages(), writes: [] }).body as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(parseDiff(p.diff, 'p').fields.some((f) => f.field === 'source')).toBe(false);
    expect(parseDiff(p.diff, 'p', true).fields.some((f) => f.field === 'source')).toBe(true);
    expect(parseProposalView(p).diffText).toBe(parseDiff(p.diff, 'p').text);
  });
  it('a source with text and no day comes as date: null, in a version and in the page', () => {
    const v = parseVersionView(one(H.old, '1'));
    expect(v.version.source).toEqual({ text: 'Chat with the dispatch group', link: null, date: null });
    expect(v.version.by).toBeNull();
    expect(one(H.old, '1').version.source.date).toBeNull();
    const pg = parsePage(structuredClone(PAGES[H.old]));
    expect(pg.source).toEqual({ name: 'Chat with the dispatch group', link: null, date: null });
    expect(parsePage(structuredClone(PAGES['00000000-0000-4000-8000-000000000020'])).source).toMatchObject({ date: null });
    // the day, when there is one, is still a day; and a source with no `date` at all is not the core's shape
    const j = structuredClone(PAGES[H.old]) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    j.source.date = '2026-13-45';
    expect(() => parsePage(j)).toThrow(ShapeError);
    delete j.source.date;
    expect(() => parsePage(j)).toThrow(ShapeError);
    const b = structuredClone(one(H.old, '1'));
    b.version.source.date = 'x';
    expect(() => parseVersionView(b)).toThrow(ShapeError);
    delete b.version.source.date;
    expect(() => parseVersionView(b)).toThrow(ShapeError);
  });
  it('a change from a source with no day to one with a day is a line of words', () => {
    const b = structuredClone(one(H.suggested, '1', '', 'atlas'));
    expect(parseVersionView(b).fields).toEqual([{ field: 'source', before: 'Safety meeting', after: 'Safety meeting, 2026-10-20' }]);
  });
  it('a change of the source is a line of words in the field list', () => {
    const b = structuredClone(one(H.mine, '2'));
    b.diff.fields = [{ field: 'source', before: { text: 'Old chat', link: null, date: '2026-10-01' }, after: { text: 'New chat', link: null, date: '2026-11-02' } }, { field: 'review_by', before: null, after: '2027-03-01' }, { field: 'aliases', before: ['a'], after: ['a', 'b'] }];
    expect(parseVersionView(b).fields).toEqual([
      { field: 'source', before: 'Old chat, 2026-10-01', after: 'New chat, 2026-11-02' }, { field: 'review_by', before: '', after: '2027-03-01' }, { field: 'aliases', before: 'a', after: 'a, b' },
    ]);
  });
  it('over 5,000 lines the core says "The change is too large to show." in the text, and it is kept as it came', () => {
    const v = parseVersionView(one(H.large, '1'));
    expect(v.diffText).toBe('The change is too large to show.');
    // (the lines of either side count: version 2 is long too, and the page now compared with itself is no change at all)
    expect(parseVersionView(one(H.large, '2')).diffText).toBe('The change is too large to show.');
    expect(parseVersionView(one(H.large, '3')).diffText).toBe('');
  });
  it('compare names the version the change is against: the page now when it is left out', () => {
    expect(one(H.mine, '1', 'compare=2').diff.body.text).toContain('+Nobody covers December 25');
    expect(one(H.mine, '2', 'compare=2').diff.body.text).toBe('');
    expect(versionAnswer(H.mine, '2', new URLSearchParams('compare=9'), 'default', pages()).status).toBe(404);
    expect(versionAnswer(H.mine, '2', new URLSearchParams('x=1'), 'default', pages()).status).toBe(400);
  });
  it('refuses a wrong shape', () => {
    const good = one(H.mine, '2');
    const bad = (f: (b: any) => void) => { const b = structuredClone(good); f(b); return () => parseVersionView(b); }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(bad((b) => (b.version.body = 5))).toThrow(ShapeError);
    expect(bad((b) => (b.version.at = 'x'))).toThrow(ShapeError);
    expect(bad((b) => (b.version.aliases = 'a'))).toThrow(ShapeError);
    expect(bad((b) => (b.version.source = { text: 'x' }))).toThrow(ShapeError);
    expect(bad((b) => (b.version.review_by = '2027-3-1'))).toThrow(ShapeError);
    expect(bad((b) => delete b.diff)).toThrow(ShapeError);
    expect(bad((b) => (b.diff.body.text = null))).toThrow(ShapeError);
    expect(bad((b) => (b.diff.fields = [{ field: 'title', before: 5, after: 'x' }]))).toThrow(ShapeError);
  });
});

describe('what the mock core does the way the core will', () => {
  const ctxOf = (p: Record<string, any>, shell = 'default', write = 'ok') => ({ PUBLIC: 'x', write, shell, pages: p, writes: [] as { origin: string | null; body: unknown }[] }); // eslint-disable-line @typescript-eslint/no-explicit-any
  it('a page that is not there, an archived one and a brief are 404, for every route', () => {
    const p = pages();
    p[H.mine].status = 'archived';
    const brief = '00000000-0000-4000-9000-000000000001';
    for (const id of [H.mine, brief, '00000000-0000-4000-8000-000000000009']) {
      expect(versionsAnswer(id, new URLSearchParams(), 'default', p).status, id).toBe(404);
      expect(versionAnswer(id, '1', new URLSearchParams(), 'default', p).status, id).toBe(404);
      expect(bringBackAnswer(id, '1', '{"base_version":1}', 'x', ctxOf(p)).status, id).toBe(404);
    }
  });
  it('bring back on a page of mine: the version seen (409 with the page now), and a new version that says what it brought back', () => {
    resetHistory();
    const p = pages();
    const ctx = ctxOf(p);
    expect(bringBackAnswer(H.mine, '1', '{"base_version":5}', 'x', ctx).status).toBe(409);
    expect(bringBackAnswer(H.mine, '1', '{"base_version":6}', 'https://other.test', ctx).status).toBe(403);
    expect(bringBackAnswer(H.mine, '1', '{}', 'x', ctx).status).toBe(422);
    expect(bringBackAnswer(H.mine, '9', '{"base_version":6}', 'x', ctx).status).toBe(404);
    const ok = bringBackAnswer(H.mine, '2', '{"base_version":6}', 'x', ctx);
    expect(ok.status).toBe(200);
    expect((ok.body as any).page).toMatchObject({ version: 7, body: p[H.mine].body }); // eslint-disable-line @typescript-eslint/no-explicit-any
    const l = parseVersionList(versionsAnswer(H.mine, new URLSearchParams(), 'default', p).body, { first: true });
    expect(l.currentVersion).toBe(7);
    expect(l.items[0]).toMatchObject({ version: 7, kind: 'bring_back', broughtBackFrom: { version: 2 }, by: { me: true }, suggestedBy: null, approvedBy: null });
  });
  it('bring back on a shared page: an owner or curator may (suggested_by = approved_by = the caller, self-approved), a member gets 403 not_yours, and every field comes back', () => {
    resetHistory();
    const p = pages();
    const ctx = ctxOf(p, 'atlasmember');
    expect(bringBackAnswer(H.team, '2', '{"base_version":5}', 'x', ctx).status).toBe(403);
    expect(bringBackAnswer(H.team, '2', '{"base_version":5}', 'x', ctxOf(p, 'default')).status).toBe(403);
    const before = structuredClone(p[H.team]);
    expect(bringBackAnswer(H.team, '2', '{"base_version":4}', 'x', ctxOf(p, 'atlas')).status).toBe(409);
    const ok = bringBackAnswer(H.team, '2', '{"base_version":5}', 'x', ctxOf(p, 'atlas'));
    expect(ok.status).toBe(200);
    const v2 = (versionAnswer(H.team, '2', new URLSearchParams('compare=2'), 'atlas', p).body as any).version; // eslint-disable-line @typescript-eslint/no-explicit-any
    const now = p[H.team];
    expect(now.version).toBe(before.version + 1);
    expect({ title: now.title, one_line: now.one_line, body: now.body, aliases: now.aliases, source: now.source, section: now.section, review: now.review.by }).toEqual({
      title: v2.title, one_line: v2.one_line, body: v2.body, aliases: v2.aliases, source: v2.source, section: 'Returns', review: v2.review_by,
    });
    expect(now.source.link).toBe('https://files.example.test/f/returns');
    expect(now.title).not.toBe(before.title);
    expect(now.aliases).not.toEqual(before.aliases);
    const l = parseVersionList(versionsAnswer(H.team, new URLSearchParams(), 'atlas', p).body, { first: true });
    expect(l.items[0]).toMatchObject({ version: 6, kind: 'bring_back', summary: 'Brought back version 2', selfApproved: true, by: { name: 'Ana', me: true }, suggestedBy: { name: 'Ana' }, approvedBy: { name: 'Ana' }, broughtBackFrom: { version: 2 } });
  });
  it('the refusals of a bring back, in the core\'s order, each with its own code', () => {
    resetHistory();
    const code = (a: { status: number; body: unknown }) => [a.status, (a.body as any).error.code, (a.body as any).error.fields?.map((f: any) => `${f.field}/${f.code}`)]; // eslint-disable-line @typescript-eslint/no-explicit-any
    const p = pages();
    // a caller who cannot read the page: 404 before the body is looked at (a body that is not JSON is 400 only on a page that can be read)
    p['00000000-0000-4000-8000-000000000999'] = { ...p[H.mine], id: '00000000-0000-4000-8000-000000000999', status: 'archived' };
    expect(code(bringBackAnswer('00000000-0000-4000-8000-000000000999', '1', 'not json', 'x', ctxOf(p)))).toEqual([404, 'not_found', undefined]);
    expect(code(bringBackAnswer('00000000-0000-4000-8000-000000000998', '1', '{"nope":1}', 'x', ctxOf(p)))).toEqual([404, 'not_found', undefined]);
    expect(code(bringBackAnswer(H.mine, '1', 'not json', 'x', ctxOf(p)))).toEqual([400, 'bad_request', undefined]);
    // a member: 403 not_yours (and on a page that is not theirs to read, 404 first)
    expect(code(bringBackAnswer(H.team, '2', '{"base_version":5}', 'x', ctxOf(p, 'atlasmember')))).toEqual([403, 'not_yours', undefined]);
    // the page moved: 409 version_conflict
    expect(code(bringBackAnswer(H.mine, '1', '{"base_version":5}', 'x', ctxOf(p)))).toEqual([409, 'version_conflict', undefined]);
    // n is the current version: 422 version/bad_format
    expect(code(bringBackAnswer(H.mine, '6', '{"base_version":6}', 'x', ctxOf(p)))).toEqual([422, 'validation_failed', ['version/bad_format']]);
    // version n says what the page says now: 422 version/not_allowed
    const same = pages();
    same[H.mine].body = (one(H.mine, '2') as any).version.body; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(code(bringBackAnswer(H.mine, '2', '{"base_version":6}', 'x', ctxOf(same)))).toEqual([422, 'validation_failed', ['version/not_allowed']]);
    expect(same[H.mine].version).toBe(6);
    // (or when the mock is told to: the web app's own comparison saw a difference)
    expect(code(bringBackAnswer(H.mine, '2', '{"base_version":6}', 'x', ctxOf(p, 'default', 'same')))).toEqual([422, 'validation_failed', ['version/not_allowed']]);
  });
  it('a bring back puts the old review day back, or today + 180 days when that day has passed; a version with none leaves none', () => {
    resetHistory();
    expect(reviewAfterBringBack('2027-03-01')).toBe('2027-03-01');
    expect(reviewAfterBringBack('2026-12-08')).toBe('2026-12-08'); // (today is not passed)
    expect(reviewAfterBringBack('2026-12-07')).toBe('2027-06-06');
    expect(reviewAfterBringBack(null)).toBeNull();
    const p = pages();
    expect(p[H.old].review.by).toBe('2027-03-01');
    expect(bringBackAnswer(H.old, '1', '{"base_version":3}', 'x', ctxOf(p)).status).toBe(200); // (version 1 was to be reviewed on 2026-11-20)
    expect(p[H.old].review).toMatchObject({ by: '2027-06-06' });
    expect(p[H.old].checked_date).toBe('2026-12-08');
    const l = parseVersionList(versionsAnswer(H.old, new URLSearchParams(), 'default', p).body, { first: true });
    expect(l.items[0]).toMatchObject({ version: 4, kind: 'bring_back', summary: 'Brought back version 1', broughtBackFrom: { version: 1 } });
    expect(parseVersionView(versionAnswer(H.old, '4', new URLSearchParams(), 'default', p).body).version.reviewBy).toBe('2027-06-06');
    // one that has not passed is kept
    resetHistory();
    const q = pages();
    expect(bringBackAnswer(H.team, '2', '{"base_version":5}', 'x', ctxOf(q, 'atlas')).status).toBe(200);
    expect(q[H.team].review.by).toBe('2027-02-01');
  });
  it('a curator\'s bring back on a page that someone else owns tells the owner; the owner\'s own, and a page of mine, tell no one', () => {
    resetHistory();
    const notified = (c: { writes: { body: unknown }[] }) => c.writes.map((w) => w.body as any).filter((b) => 'notified' in b); // eslint-disable-line @typescript-eslint/no-explicit-any
    const q = pages();
    const c1 = ctxOf(q, 'atlas');
    expect(bringBackAnswer(H.team, '2', '{"base_version":5}', 'x', c1).status).toBe(200);
    expect(notified(c1)).toEqual([{ notified: 'Alex Example', page: H.team, because: 'bring_back', version: 6 }]);
    resetHistory();
    const c2 = ctxOf(pages(), 'default');
    expect(bringBackAnswer(H.mine, '2', '{"base_version":6}', 'x', c2).status).toBe(200);
    expect(notified(c2)).toEqual([]);
    // a refused one tells no one
    const c3 = ctxOf(pages(), 'atlasmember');
    expect(bringBackAnswer(H.team, '2', '{"base_version":5}', 'x', c3).status).toBe(403);
    expect(notified(c3)).toEqual([]);
  });
  it('a 409 that carries no page, and a 200 that cannot be read, are there to be met', () => {
    resetHistory();
    const p = pages();
    expect(bringBackAnswer(H.mine, '2', '{"base_version":6}', 'x', ctxOf(p, 'default', 'conflict'))).toEqual({ status: 409, body: { error: { code: 'version_conflict', message: 'x' } } });
    expect(bringBackAnswer(H.mine, '2', '{"base_version":6}', 'x', ctxOf(p, 'default', 'unreadable')).status).toBe(200);
    expect(p[H.mine].version).toBe(6);
  });
});

describe('the core\'s own 409 for a bring back is read as "the page moved"', () => {
  // the body the core builds (src/api.ts): { error: { code: 'version_conflict', message, current_version, current } }, `current` being the page as GET /api/pages/:id gives it
  const send = (body: unknown) => act({ send: () => Promise.reject(new CoreError('conflict', body, true)) }, 'POST', PATHS.bringBack(H.mine, 2), { base_version: 5 }, 'x');
  it('with the page now in it: the version and the page', async () => {
    const body = { error: { code: 'version_conflict', message: 'Someone else changed this page.', current_version: 7, current: structuredClone(PAGES[H.mine]) } };
    expect(await send(body)).toMatchObject({ kind: 'moved', version: 7, page: { id: H.mine } });
  });
  it('the mock sends the same body', () => {
    const a = bringBackAnswer(H.mine, '2', '{"base_version":5}', 'x', { PUBLIC: 'x', write: 'ok', shell: 'default', pages: pages(), writes: [] });
    expect(a.status).toBe(409);
    const e = (a.body as any).error; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(Object.keys(e).sort()).toEqual(['code', 'current', 'current_version', 'message']);
    expect(e.code).toBe('version_conflict');
    expect(e.current_version).toBe(e.current.version);
  });
  it('with a page that cannot be read, or none: still the page moved', async () => {
    expect(await send({ error: { code: 'version_conflict', message: 'x', current_version: 7, current: { id: 5 } } })).toEqual({ kind: 'moved', page: null, version: null });
    expect(await send({ error: { code: 'version_conflict', message: 'x' } })).toEqual({ kind: 'moved', page: null, version: null });
  });
});

describe('History can be turned on (NYX_HISTORY)', () => {
  it('only exactly "on" is on: unset, empty, off and anything else is off', () => {
    expect(['on', ' on ', 'on\n'].map(parseHistoryFlag)).toEqual([true, true, true]);
    expect([undefined, '', 'off', 'ON', 'On', 'yes', '1', 'true', 'onn', 'no'].map(parseHistoryFlag)).toEqual(Array(10).fill(false));
  });
});
