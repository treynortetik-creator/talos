import { describe, expect, it } from 'vitest';
import { ShapeError, parseSetupStatus } from '#lib/server/validate.ts';
import { ANSWERS, BAD_SETUP, P, at, SETUP, SETUP_LINES } from '../mock/fixtures.ts';

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const pathOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof ShapeError) return e.path;
    throw e;
  }
  return 'no error';
};
const good = Object.entries(SETUP).filter(([name]) => !(name in BAD_SETUP));

describe('what the core sends for set-up is checked before the app reads it', () => {
  it.each(good)('lets the fixture "%s" through', (_name, raw) => {
    const s = parseSetupStatus(clone(raw));
    expect(s.questions).toHaveLength(6);
    expect(s.total).toBe(6);
  });

  it('rebuilds it in our words: the questions keep their key and order, the core\'s own titles and the rest it knows are not passed on', () => {
    const s = parseSetupStatus(clone({ ...SETUP.asking3, extra: 'x', brief: { time: '06:37', time_zone: 'Nowhere/Land', first: 'none', extra: 1 } }));
    expect(s).toEqual({
      state: 'asking',
      connection: { connected: true, since: at('2026-12-08', '09:02'), signedInAs: 'Tamsin Okafor' },
      connect: { mcpUrl: 'https://nyx.example.test/mcp', lines: SETUP_LINES },
      sources: [{ kind: 'meetings', on: false }, { kind: 'mail', on: true }, { kind: 'files', on: true }, { kind: 'chat', on: false }, { kind: 'calendar', on: true }],
      questions: [
        { n: 1, key: 'name_voice', state: 'answered', answer: ANSWERS[0], answeredAt: at('2026-12-08', '09:05') },
        { n: 2, key: 'work_team', state: 'answered', answer: ANSWERS[1], answeredAt: at('2026-12-08', '09:07') },
        { n: 3, key: 'off_plate', state: 'answered', answer: ANSWERS[2], answeredAt: at('2026-12-08', '09:08') },
        { n: 4, key: 'never', state: 'asking', answer: null, answeredAt: null },
        { n: 5, key: 'hours_brief', state: 'not_yet', answer: null, answeredAt: null },
        { n: 6, key: 'working_on', state: 'not_yet', answer: null, answeredAt: null },
      ],
      answered: 3,
      total: 6,
      currentQuestion: 4,
      quietMinutes: 1,
      missingRequired: ['never'],
      done: false,
      doneAt: null,
      firstPages: [],
      brief: { time: '06:37', first: 'none' },
      truncated: false,
    });
    expect(JSON.stringify(s)).not.toMatch(/What to call the assistant|last_seen|first_pages|extra|title/);
  });

  it('reads the first pages (their id and title only) and the brief at the end of set-up', () => {
    const s = parseSetupStatus(clone(SETUP.done));
    expect(s.doneAt).toBe(at('2026-12-08', '09:20'));
    expect(s.firstPages).toEqual([{ id: P(31), title: 'How to work with me' }, { id: P(32), title: 'My work' }, { id: P(33), title: 'My open items' }]);
    expect(s.brief).toEqual({ time: '06:37', first: 'making' });
    expect(JSON.stringify(s)).not.toMatch(/owner|review|checked_date|time_zone/);
    expect(parseSetupStatus(clone(SETUP.donebare))).toMatchObject({ firstPages: [], brief: { time: null, first: 'none' } });
  });

  it('a core that leaves out done_at, first_pages or brief is read as having nothing there (not a wrong shape); one that sends them wrongly is still refused', () => {
    for (const name of ['asking3', 'done', 'notconnected']) {
      const raw = clone(SETUP[name]) as Record<string, unknown>;
      delete raw.done_at;
      delete raw.first_pages;
      delete raw.brief;
      const s = parseSetupStatus(raw);
      expect(s.doneAt, name).toBeNull();
      expect(s.firstPages, name).toEqual([]);
      expect(s.brief, name).toEqual({ time: null, first: 'none' });
      expect(s.questions, name).toHaveLength(6);
    }
    for (const [key, bad, path] of [['done_at', 'yesterday', 'setup.done_at'], ['first_pages', 'none', 'setup.first_pages'], ['brief', 'soon', 'setup.brief']] as const) {
      const raw = { ...(clone(SETUP.done) as Record<string, unknown>), [key]: bad };
      expect(pathOf(() => parseSetupStatus(raw)), key).toBe(path);
    }
  });

  it('keeps the lines to copy exactly as given: in order, with their spaces, never trimmed, never joined, never built', () => {
    const lines = ['  claude mcp add  nyx ', 'claude plugin install nyx@example-market', 'claude mcp login nyx'];
    expect(parseSetupStatus(clone({ ...SETUP.notconnected, connect: { mcp_url: 'https://nyx.example.test/mcp', lines } })).connect.lines).toEqual(lines);
    expect(parseSetupStatus(clone(SETUP.oneline)).connect.lines).toEqual([SETUP_LINES[0]]);
    expect(parseSetupStatus(clone(SETUP.manylines)).connect.lines).toHaveLength(4);
  });

  it.each([
    ['badstate', 'setup.state'],
    ['badnoquestions', 'setup.questions'],
    ['badfive', 'setup.questions'],
    ['badorder', 'setup.questions[0].n'],
    ['badnolines', 'setup.connect.lines'],
    ['badnull', 'setup.connect.lines'],
    ['badnewline', 'setup.connect.lines[0]'],
    ['badbidi', 'setup.connect.lines[0]'],
    ['badlong', 'setup.connect.lines[0]'],
    ['badnumber', 'setup.connect.lines[1]'],
    ['badfirstpages', 'setup.first_pages[0].title'],
    ['badbrief', 'setup.brief.time'],
    ['badfirst', 'setup.brief.first'],
  ])('refuses "%s", naming only the field (%s)', (name, path) => {
    expect(pathOf(() => parseSetupStatus(clone(BAD_SETUP[name])))).toBe(path);
  });

  it('refuses questions whose keys are not the six in order, even when their numbers are right (the words are ours, chosen by key)', () => {
    const raw = clone(SETUP.connected) as { questions: { key: string }[] };
    [raw.questions[0]!.key, raw.questions[1]!.key] = [raw.questions[1]!.key, raw.questions[0]!.key];
    expect(pathOf(() => parseSetupStatus(raw))).toBe('setup.questions[0].key');
  });

  it('refuses a line it would have to cut, rather than cutting a command: 2,000 is fine, 2,001 is a wrong shape', () => {
    const ok = 'a'.repeat(2_000);
    expect(parseSetupStatus(clone({ ...SETUP.notconnected, connect: { mcp_url: 'https://nyx.example.test/mcp', lines: [ok] } })).connect.lines[0]).toBe(ok);
    expect(pathOf(() => parseSetupStatus(clone({ ...SETUP.notconnected, connect: { mcp_url: 'https://nyx.example.test/mcp', lines: [`${ok}a`] } })))).toBe('setup.connect.lines[0]');
    expect(pathOf(() => parseSetupStatus(clone({ ...SETUP.notconnected, connect: { mcp_url: 'a'.repeat(2_001), lines: [ok] } })))).toBe('setup.connect.mcp_url');
  });

  it('refuses what a line may not hide: a tab, a carriage return, a zero-width mark, an empty line', () => {
    for (const bad of ['a\tb', 'a\rb', 'a​b', 'a\u0007b', 'a b', '']) expect(pathOf(() => parseSetupStatus(clone({ ...SETUP.notconnected, connect: { mcp_url: 'https://nyx.example.test/mcp', lines: [bad] } }))), JSON.stringify(bad)).toBe('setup.connect.lines[0]');
  });

  it('checks the counts and the question being asked', () => {
    const raw = SETUP.asking3 as Record<string, unknown>;
    expect(pathOf(() => parseSetupStatus(clone({ ...raw, total: 5 })))).toBe('setup.total');
    expect(pathOf(() => parseSetupStatus(clone({ ...raw, answered: 7 })))).toBe('setup.answered');
    expect(pathOf(() => parseSetupStatus(clone({ ...raw, answered: -1 })))).toBe('setup.answered');
    expect(pathOf(() => parseSetupStatus(clone({ ...raw, current_question: 7 })))).toBe('setup.current_question');
    expect(pathOf(() => parseSetupStatus(clone({ ...raw, current_question: null })))).toBe('no error');
    expect(pathOf(() => parseSetupStatus(clone({ ...raw, quiet_minutes: 'many' })))).toBe('setup.quiet_minutes');
    expect(pathOf(() => parseSetupStatus(clone({ ...raw, missing_required: ['colour'] })))).toBe('setup.missing_required[0]');
    expect(pathOf(() => parseSetupStatus(clone({ ...raw, done: 'no' })))).toBe('setup.done');
    expect(pathOf(() => parseSetupStatus(clone({ ...raw, connection: null })))).toBe('setup.connection');
    expect(pathOf(() => parseSetupStatus(clone({ ...raw, sources: [{ kind: 'fax', on: true }] })))).toBe('setup.sources[0].kind');
    expect(pathOf(() => parseSetupStatus(null))).toBe('setup');
  });

  it('the answers are the person\'s own words: kept as they are, cut at 4,000 characters with a mark, never refused', () => {
    const s = parseSetupStatus(clone(SETUP.hostile));
    expect(s.questions[0]?.answer).toBe('<script>window.__pwned=1</script> **bold** [click](javascript:window.__pwned=1) {@html "<b>x</b>"}');
    expect(s.questions[1]?.answer).toContain('Line one\nLine two\n\nAfter a gap');
    expect(s.questions[3]?.answer).toHaveLength(4_000);
    expect(s.questions[3]?.answer?.endsWith('…')).toBe(true);
  });

  it('the address to paste into Claude must be https: a plain address, a script and a bare host are wrong shapes', () => {
    const withUrl = (u: string) => clone({ ...SETUP.notconnected, connect: { mcp_url: u, lines: SETUP_LINES } });
    expect(parseSetupStatus(withUrl('https://nyx.example.test/mcp')).connect.mcpUrl).toBe('https://nyx.example.test/mcp');
    for (const bad of ['http://nyx.example.test/mcp', 'nyx.example.test/mcp', 'javascript:alert(1)', 'HTTP://x.test', ' https://nyx.example.test/mcp']) expect(pathOf(() => parseSetupStatus(withUrl(bad))), bad).toBe('setup.connect.mcp_url');
  });

  it('says when an answer was cut at 4,000 characters (the screen then says more is not shown), and that does not carry over to the next parse', () => {
    expect(parseSetupStatus(clone(SETUP.hostile)).truncated).toBe(true);
    expect(parseSetupStatus(clone(SETUP.connected)).truncated).toBe(false);
    expect(parseSetupStatus(clone(SETUP.hostile)).truncated).toBe(true);
    expect(parseSetupStatus(clone(SETUP.ready)).truncated).toBe(false);
  });

  it('the message names only the field, never a value', () => {
    expect(() => parseSetupStatus(clone(BAD_SETUP.badnewline))).toThrow(new ShapeError('setup.connect.lines[0]'));
    expect(new ShapeError('setup.connect.lines[0]').message).toBe('shape: setup.connect.lines[0]');
  });
});
