import { describe, expect, it } from 'vitest';
import { CoreError } from '#lib/server/core.ts';
import { act, fieldList, rawFields } from '#lib/server/proposalact.ts';
import { parseBare, parseDeciders, parseExpired, parseProposal, parseProposalConflict, parseProposalList, parseProposalView, parseWrapped } from '#lib/server/validate-reviews.ts';
import { ShapeError } from '#lib/server/validate.ts';
import { clearAllDrafts, readWords, suggestDraftKey, writeWords, wordsKey } from '#lib/draft.ts';
import { parseReviewsFlag } from '#lib/server/config.ts';
import { PR, answer, callerOf, create, decide, other, read, resetReviews, resubmit, unified, withDeciders, withdraw } from '../mock/reviews.ts';
import { PAGES, P } from '../mock/fixtures.ts';

// The mock core answers in the real core's shapes: its answers are what these parsers are given.
const pages = () => structuredClone(PAGES) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ctx = (shell: string, p = pages()) => ({ PUBLIC: 'http://x', write: 'ok', shell, pages: p, writes: [] as { origin: string | null; body: unknown }[] });
const get = (shell: string, id: string) => (read(id, new URLSearchParams(), ctx(shell)) as { body: any }).body; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('a proposal as the core sends it', () => {
  it('is read whole: who asked, who was asked, who decided, the words, the revision and what the person may do', () => {
    resetReviews();
    const v = parseProposalView(get('atlas', PR(1)));
    const p = v.proposal;
    expect(p).toMatchObject({ id: PR(1), kind: 'change', state: 'open', revision: 1, baseVersion: 1, pageMoved: false, decideAs: ['curator'], selfApproved: false });
    expect(p.proposer).toMatchObject({ name: 'Ben', me: false });
    expect(p.reviewer).toMatchObject({ name: 'Alex Example', me: false });
    expect(p.can).toEqual({ withdraw: false, decide: true, answer: false, resubmit: false });
    expect(p.reviewBy).toBeNull();
    expect(p.source).toEqual({ text: 'Depot meeting notes', link: null, date: '2026-12-04' });
    expect(p.events.map((e) => e.kind)).toEqual(['created']);
    expect(v.baseBody).toContain('A line about return labels.');
    expect(v.proposedBody).toContain('the new limit of 45 days');
    expect(v.diffText.startsWith('--- base (version 1)\n+++ proposed\n@@')).toBe(true);
    expect(v.fields).toEqual([]); // (the source is told on its own line)
    expect(v.current).toBeNull();
  });
  it('a decided one has decided_by, and the role it was decided as; one that asked has the question', () => {
    resetReviews();
    expect(parseProposal(get('atlas', PR(6)).proposal)).toMatchObject({ state: 'merged', decidedBy: { name: 'Ana', me: true }, decidedAs: 'owner' });
    expect(parseProposal(get('atlas', PR(11)).proposal)).toMatchObject({ state: 'merged', selfApproved: true });
    expect(parseProposal(get('atlas', PR(5)).proposal)).toMatchObject({ state: 'changes_requested', note: 'Is the greeting for the main line only?' });
    expect(parseProposal(get('atlas', PR(13)).proposal)).toMatchObject({ state: 'rejected', note: 'Already on the calendar page.', decidedBy: { name: 'Ana' } });
  });
  it('a moved page carries the page as it is now', () => {
    resetReviews();
    const v = parseProposalView(get('atlas', PR(3)));
    expect(v.proposal.pageMoved).toBe(true);
    expect(v.proposal.currentVersion).toBe(2);
    expect(v.current?.version).toBe(2);
    expect(v.current?.body).toContain('Alex added this line.');
  });
  it('a diff the core will not work out is its own line', () => {
    resetReviews();
    expect(parseProposalView(get('atlas', PR(10))).diffText).toBe('The change is too large to show.');
  });
  it('the lists carry the counts and the rows', () => {
    resetReviews();
    const l = parseProposalList(read(null, new URLSearchParams('view=waiting'), ctx('atlas')).body);
    expect(l.counts.waiting).toBe(l.items.length);
    expect(l.items.every((r) => r.state === 'open' && r.decideAs.length > 0)).toBe(true);
    expect(l.items.some((r) => r.proposer.me)).toBe(true); // (the one Ana asked herself)
    expect(l.items[0]?.waitingDays).toBeGreaterThanOrEqual(l.items.at(-1)?.waitingDays ?? 0);
    expect(parseProposalList(read(null, new URLSearchParams('view=mine'), ctx('atlas')).body).items.every((r) => r.proposer.me)).toBe(true);
    expect(parseProposalList(read(null, new URLSearchParams('view=decided'), ctx('atlas')).body).items.every((r) => ['merged', 'rejected', 'withdrawn', 'expired'].includes(r.state))).toBe(true);
  });
  it('the bare answers (answer, withdraw) and the wrapped ones (decide, create, resubmit) are told apart', () => {
    resetReviews();
    const c = ctx('atlas');
    const decided = decide(PR(1), JSON.stringify({ decision: 'reject', note: 'No.', revision: 1 }), 'http://x', c).body;
    expect(parseWrapped(decided).state).toBe('rejected');
    expect(() => parseBare(decided)).toThrow(ShapeError);
    const bare = withdraw(PR(8), '{}', 'http://x', ctx('atlasmember')).body;
    expect(parseBare(bare).state).toBe('withdrawn');
    expect(() => parseWrapped(bare)).toThrow(ShapeError);
  });
  it('a wrong shape is a ShapeError, never half a screen', () => {
    resetReviews();
    const good = get('atlas', PR(1));
    for (const [path, mutate] of [
      ['state', (b: any) => (b.proposal.state = 'sleeping')], // eslint-disable-line @typescript-eslint/no-explicit-any
      ['revision', (b: any) => (b.proposal.revision = '1')], // eslint-disable-line @typescript-eslint/no-explicit-any
      ['can', (b: any) => delete b.proposal.can], // eslint-disable-line @typescript-eslint/no-explicit-any
      ['diff', (b: any) => (b.diff.body.text = null)], // eslint-disable-line @typescript-eslint/no-explicit-any
      ['proposer', (b: any) => (b.proposal.proposer = { display_name: '' })], // eslint-disable-line @typescript-eslint/no-explicit-any
      ['decide_as', (b: any) => (b.proposal.decide_as = ['boss'])], // eslint-disable-line @typescript-eslint/no-explicit-any
    ] as const) {
      const b = JSON.parse(JSON.stringify(good));
      mutate(b);
      expect(() => parseProposalView(b), path).toThrow(ShapeError);
    }
    expect(() => parseProposalView(null)).toThrow(ShapeError);
    expect(() => parseProposalList({ counts: {}, items: [] })).toThrow(ShapeError);
  });
});

describe('the owner and curators of a page, and the pages to check again', () => {
  it('the deciders come from the page; a page with none has none', () => {
    const pg = withDeciders(pages()[P(43)], 'atlas');
    expect(parseDeciders(pg)).toEqual([{ name: 'Alex Example', me: false, role: 'owner' }, { name: 'Ana', me: true, role: 'curator' }]);
    expect(parseDeciders({})).toEqual([]);
    expect(() => parseDeciders({ deciders: [{ person: { id: 'x', display_name: 'A', is_me: false }, role: 'king' }] })).toThrow(ShapeError);
  });
  it('the pages to check again are the ones the person owns whose review date has passed', () => {
    const start = { expired_pages: { total: 1, items: [{ id: P(46), title: 'Old checklist', place: { kind: 'team', id: 't', name: 'Atlas' }, review: { by: '2026-12-01', status: 'late', days_left: -7 }, version: 1 }] } };
    expect(parseExpired(start)).toEqual([{ id: P(46), title: 'Old checklist', place: { kind: 'team', name: 'Atlas' }, reviewBy: '2026-12-01', version: 1 }]);
    expect(() => parseExpired({})).toThrow(ShapeError);
  });
  it('a 409 about a proposal says which, and carries the proposal when it can be read', () => {
    resetReviews();
    const c = ctx('atlas');
    decide(PR(1), JSON.stringify({ decision: 'reject', note: 'No.', revision: 1 }), 'http://x', c);
    const again = decide(PR(1), JSON.stringify({ decision: 'reject', note: 'No.', revision: 1 }), 'http://x', c);
    expect(again.status).toBe(409);
    const parsed = parseProposalConflict(again.body);
    expect(parsed?.code).toBe('already_decided');
    expect(parsed?.proposal?.state).toBe('rejected');
    expect(parseProposalConflict({ error: { code: 'proposer_left', proposal: 'junk' } })).toEqual({ code: 'proposer_left', proposal: null });
    expect(parseProposalConflict('junk')).toBeNull();
  });
});

describe('what the core answers to a write', () => {
  const sender = (e: unknown) => ({ send: async () => { if (e instanceof Error) throw e; return e; } });
  const go = (e: unknown) => act(sender(e), 'POST', '/api/proposals', {}, 'http://x');
  it('done: the answer, to be read by the caller', async () => expect(await go({ a: 1 })).toEqual({ kind: 'ok', value: { a: 1 } }));
  it('a refusal, and a 404, say nothing was done', async () => {
    expect(await go(new CoreError('not_allowed'))).toEqual({ kind: 'refused' });
    expect(await go(new CoreError('bad_request'))).toEqual({ kind: 'refused' });
    expect(await go(new CoreError('not_found'))).toEqual({ kind: 'gone' });
  });
  it('a connection that never opened is "unreachable"; one that may have been used is "unsure"; so is a 5xx', async () => {
    expect(await go(new CoreError('unreachable', undefined, false))).toEqual({ kind: 'unreachable' });
    expect(await go(new CoreError('unreachable', undefined, true))).toEqual({ kind: 'unsure' });
    expect(await go(new CoreError('failed', undefined, true))).toEqual({ kind: 'unsure' });
  });
  it('a 2xx whose body cannot be read was done, and is not done again', async () => expect(await go(new CoreError('failed', undefined, true, true))).toEqual({ kind: 'ok', value: null }));
  it('signed out ends the whole answer', async () => {
    await expect(go(new CoreError('signed_out'))).rejects.toBeInstanceOf(CoreError);
    await expect(go(new Error('bug'))).rejects.toThrow('bug');
  });
  it('a 422 names the fields, codes only', async () => {
    const body = { error: { code: 'validation_failed', message: 'secret', fields: [{ field: 'reason', code: 'required', message: 'secret' }, { field: 'source.date', code: 'weird' }, { code: 'x' }, 5] } };
    expect(await go(new CoreError('invalid', body))).toEqual({ kind: 'invalid', fields: [{ field: 'reason', code: 'required' }, { field: 'source.date', code: 'bad_format' }], raw: [{ field: 'reason', code: 'required' }, { field: 'source.date', code: 'weird' }] });
    expect(rawFields('junk')).toEqual([]);
    expect(rawFields({ error: { fields: [{ field: 'version', code: 'not_allowed' }, { field: 'x' }, { code: 'y' }, 5, null] } })).toEqual([{ field: 'version', code: 'not_allowed' }]);
    expect(fieldList('junk')).toEqual([]);
    expect(fieldList({ error: { fields: 'no' } })).toEqual([]);
  });
  it('a 409 is the page moving, or the proposal having moved on', async () => {
    resetReviews();
    const moved = (await go(new CoreError('conflict', decide(PR(3), JSON.stringify({ decision: 'approve', revision: 1 }), 'http://x', ctx('atlas')).body, true))) as { kind: string; page: { version: number } | null; version: number };
    expect(moved.kind).toBe('moved');
    expect(moved.version).toBe(2);
    expect(moved.page?.version).toBe(2);
    const left = await go(new CoreError('conflict', decide(PR(9), JSON.stringify({ decision: 'approve', revision: 1 }), 'http://x', ctx('atlas')).body, true));
    expect(left).toMatchObject({ kind: 'decided', code: 'proposer_left' });
    const changed = (() => { other(PR(14), 'revises', pages()); return null; })();
    void changed;
    expect(await go(new CoreError('conflict', { error: { code: 'weird' } }, true))).toMatchObject({ kind: 'decided', code: 'weird', proposal: null });
  });
});

describe('the mock core keeps to the real one where the web app could get it wrong', () => {
  it('a reject needs a note, an ask on your own is refused, the revision is named, and a stale one is "proposal_changed"', () => {
    resetReviews();
    const c = ctx('atlas');
    const send = (id: string, b: object) => decide(id, JSON.stringify(b), 'http://x', c);
    expect(send(PR(1), { decision: 'reject', revision: 1 }).status).toBe(422);
    expect(send(PR(1), { decision: 'reject', note: ' ', revision: 1 }).status).toBe(422);
    expect(send(PR(1), { decision: 'approve' }).status).toBe(422);
    expect(send(PR(12), { decision: 'ask', note: 'Why?', revision: 1 }).status).toBe(422);
    other(PR(1), 'revises', c.pages);
    expect((send(PR(1), { decision: 'approve', revision: 1 }).body as any).error.code).toBe('proposal_changed'); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(send(PR(1), { decision: 'approve', revision: 2 }).status).toBe(200);
    expect(decide(PR(1), '{}', 'http://elsewhere', c).status).toBe(403);
  });
  it('approving writes the page, both names, and the proposer; asking is only for a question', () => {
    resetReviews();
    const c = ctx('atlas');
    const r = decide(PR(1), JSON.stringify({ decision: 'approve', revision: 1 }), 'http://x', c).body as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(r.merged).toMatchObject({ version: 2, self_approved: false });
    expect(c.pages[P(43)].body).toContain('the new limit of 45 days');
    expect(c.pages[P(43)].last_change.self_approved).toBe(false);
    const own = decide(PR(12), JSON.stringify({ decision: 'approve', revision: 1 }), 'http://x', c).body as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(own.merged.self_approved).toBe(true);
    expect(own.proposal.self_approved).toBe(true);
  });
  it('an answer is bare and goes back to open with a new revision; only the proposer may answer', () => {
    resetReviews();
    const c = ctx('atlasmember');
    const a = answer(PR(5), JSON.stringify({ answer: 'Main line only.' }), 'http://x', c).body as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(a).toMatchObject({ state: 'open', revision: 2 });
    expect(answer(PR(1), JSON.stringify({ answer: 'x' }), 'http://x', c).status).toBe(409);
    expect(answer(PR(5), JSON.stringify({ answer: '' }), 'http://x', ctx('atlasmember')).status).toBeGreaterThanOrEqual(409);
  });
  it('a new suggestion needs a reason, a source and its day, a different body, and the version it started from', () => {
    resetReviews();
    const c = ctx('atlasmember');
    const body = { page_id: P(43), base_version: 1, changes: { body: 'New.' }, reason: 'R', source: { text: 'S', date: '2026-12-07' } };
    const post = (b: object) => create(JSON.stringify(b), 'http://x', c);
    expect(post({ ...body, reason: '' }).status).toBe(422);
    expect(post({ ...body, source: { text: 'S' } }).status).toBe(422);
    expect(post({ ...body, changes: { body: c.pages[P(43)].body } }).status).toBe(422);
    expect(post({ ...body, base_version: 3 }).status).toBe(409);
    expect(post({ ...body, approve_now: true }).status).toBe(403);
    const made = post(body);
    expect(made.status).toBe(201);
    expect(parseWrapped(made.body).reviewer?.name).toBe('Alex Example');
    expect(callerOf('atlasmember')).toBe('Ben');
  });
  it('takes a source link and a review day as the core does, keeps the page\'s link unless null, and holds one live copy per family', () => {
    resetReviews();
    const c = ctx('atlasmember');
    const body = { page_id: P(43), base_version: 1, changes: { body: 'New.' }, reason: 'R', source: { text: 'S', date: '2026-12-07' } };
    const post = (b: object) => create(JSON.stringify(b), 'http://x', c);
    for (const link of ['http://x.test', 'HTTPS://x.test', 'https://u@example.com']) expect(post({ ...body, source: { ...body.source, link } }).status, link).toBe(422);
    for (const review_by of ['1999-12-31', '3000-01-01', '2027-02-31', '']) expect(post({ ...body, review_by }).status, review_by).toBe(422);
    const made = parseWrapped(post({ ...body, source: { ...body.source, link: 'https://example.com/n' }, review_by: '2027-05-19' }).body);
    expect(made.source.link).toBe('https://example.com/n');
    expect(made.reviewBy).toBe('2027-05-19');
    expect(parseWrapped(post({ ...body, source: { ...body.source, link: null } }).body).source.link).toBeNull();
    // sending PR(5) again twice: the second is refused while the first is open
    const first = resubmit(PR(16), '{}', 'http://x', ctx('atlas'));
    expect(first.status).toBe(201);
    expect(resubmit(PR(16), '{}', 'http://x', ctx('atlas')).status).toBe(409);
  });
  it('a unified diff has three lines of context and the core\'s header', () => {
    expect(unified('a\nb\nc\nd\ne\nf\ng\nh', 'a\nb\nc\nX\ne\nf\ng\nh', 3)).toBe('--- base (version 3)\n+++ proposed\n@@ -1,7 +1,7 @@\n a\n b\n c\n-d\n+X\n e\n f\n g\n');
    expect(unified('a', 'a', 1)).toBe('');
  });
});

describe('the words kept on the device', () => {
  const store = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } as unknown as Storage;
  };
  it('are written and read back by name, and only when they are all text', () => {
    const s = store();
    const key = suggestDraftKey('abc123', 'page-1');
    expect(key).toBe('nyx-draft:abc123:suggest-page-1');
    expect(readWords(s, key, ['a', 'b'])).toBeNull();
    expect(writeWords(s, key, { a: 'x', b: 'y' })).toBe(true);
    expect(readWords(s, key, ['a', 'b'])).toEqual({ a: 'x', b: 'y' });
    expect(readWords(s, key, ['a', 'c'])).toBeNull();
    s.setItem(key, '{"a":1,"b":"y"}');
    expect(readWords(s, key, ['a', 'b'])).toBeNull();
    s.setItem(key, 'not json');
    expect(readWords(s, key, ['a', 'b'])).toBeNull();
  });
  it('go with every other draft at sign-out', () => {
    const s = store();
    writeWords(s, wordsKey('p', 'suggest-1'), { a: 'x' });
    writeWords(s, wordsKey('p', 'review-2-reject'), { note: 'x' });
    s.setItem('other', 'kept');
    clearAllDrafts(s);
    expect(s.length).toBe(1);
  });
  it('a storage that refuses throws nothing', () => {
    const broken = { getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); } } as unknown as Storage;
    expect(readWords(broken, 'k', ['a'])).toBeNull();
    expect(writeWords(broken, 'k', { a: 'x' })).toBe(false);
  });
});

describe('Reviews can be turned off (NYX_REVIEWS)', () => {
  it('unset, empty and anything but "off" is on; "off" is off, in any case, with spaces', () => {
    expect([undefined, '', 'on', 'yes', '1', 'true', 'offf', 'no'].map(parseReviewsFlag)).toEqual([true, true, true, true, true, true, true, true]);
    expect(['off', 'OFF', ' Off '].map(parseReviewsFlag)).toEqual([false, false, false]);
  });
});
