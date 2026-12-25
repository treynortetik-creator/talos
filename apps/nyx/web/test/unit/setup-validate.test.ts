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

  it('refuses what a line may not hide: a tab, a carriage return, a zero-width mark, an empty line', () => {
    for (const bad of ['a\tb', 'a\rb', 'a​b', 'a\u0007b', 'a b', '']) expect(pathOf(() => parseSetupStatus(clone({ ...SETUP.notconnected, connect: { mcp_url: 'https://nyx.example.test/mcp', lines: [bad] } }))), JSON.stringify(bad)).toBe('setup.connect.lines[0]');
  });

  it('the address to paste into Claude must be https: a plain address, a script and a bare host are wrong shapes', () => {
    const withUrl = (u: string) => clone({ ...SETUP.notconnected, connect: { mcp_url: u, lines: SETUP_LINES } });
    expect(parseSetupStatus(withUrl('https://nyx.example.test/mcp')).connect.mcpUrl).toBe('https://nyx.example.test/mcp');
    for (const bad of ['http://nyx.example.test/mcp', 'nyx.example.test/mcp', 'javascript:alert(1)', 'HTTP://x.test', ' https://nyx.example.test/mcp']) expect(pathOf(() => parseSetupStatus(withUrl(bad))), bad).toBe('setup.connect.mcp_url');
  });
});
