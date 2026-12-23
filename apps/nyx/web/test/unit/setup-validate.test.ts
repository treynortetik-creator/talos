import { describe, expect, it } from 'vitest';
import { ShapeError, parseSetupStatus } from '#lib/server/validate.ts';
import { BAD_SETUP, SETUP, SETUP_LINES } from '../mock/fixtures.ts';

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

describe('what the core sends for set-up is checked before the app reads it', () => {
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

  it('refuses a line it would have to cut, rather than cutting a command: 2,000 is fine, 2,001 is a wrong shape', () => {
    const ok = 'a'.repeat(2_000);
    expect(parseSetupStatus(clone({ ...SETUP.notconnected, connect: { mcp_url: 'https://nyx.example.test/mcp', lines: [ok] } })).connect.lines[0]).toBe(ok);
    expect(pathOf(() => parseSetupStatus(clone({ ...SETUP.notconnected, connect: { mcp_url: 'https://nyx.example.test/mcp', lines: [`${ok}a`] } })))).toBe('setup.connect.lines[0]');
    expect(pathOf(() => parseSetupStatus(clone({ ...SETUP.notconnected, connect: { mcp_url: 'a'.repeat(2_001), lines: [ok] } })))).toBe('setup.connect.mcp_url');
  });

  it('refuses what a line may not hide: a tab, a carriage return, a zero-width mark, an empty line', () => {
    for (const bad of ['a\tb', 'a\rb', 'a​b', 'a\u0007b', 'a b', '']) expect(pathOf(() => parseSetupStatus(clone({ ...SETUP.notconnected, connect: { mcp_url: 'https://nyx.example.test/mcp', lines: [bad] } }))), JSON.stringify(bad)).toBe('setup.connect.lines[0]');
  });

  it('the address to paste into Claude must be https: a plain address, a script and a bare host are wrong shapes', () => {
    const withUrl = (u: string) => clone({ ...SETUP.notconnected, connect: { mcp_url: u, lines: SETUP_LINES } });
    expect(parseSetupStatus(withUrl('https://nyx.example.test/mcp')).connect.mcpUrl).toBe('https://nyx.example.test/mcp');
    for (const bad of ['http://nyx.example.test/mcp', 'nyx.example.test/mcp', 'javascript:alert(1)', 'HTTP://x.test', ' https://nyx.example.test/mcp']) expect(pathOf(() => parseSetupStatus(withUrl(bad))), bad).toBe('setup.connect.mcp_url');
  });
});
