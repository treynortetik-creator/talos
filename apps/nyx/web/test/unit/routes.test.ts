import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// These first segments belong to other things (sign-in, hooks, health checks, tool endpoints): no page of the app may take them.
const RESERVED = ['mcp', '.well-known', 'authorize', 'token', 'register', 'revoke', 'auth', 'oauth', 'hook', 'api', 'healthz'];

/** The first address segments the routes make: folders in src/routes, looking inside (groups), which add nothing to an address. */
const firstSegments = (dir: string): string[] =>
  readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory()).flatMap((n) => (/^\(.*\)$/.test(n) ? firstSegments(join(dir, n)) : [n]));

describe('the routes', () => {
  it('has some first segments to look at', () => {
    expect(firstSegments('src/routes')).toEqual(expect.arrayContaining(['team', 'explore', 'sign-in', 'choose-password', 'zone']));
  });
  it('none starts with a reserved name', () => {
    for (const seg of firstSegments('src/routes'))
      for (const r of RESERVED) expect(seg.toLowerCase().startsWith(r), `${seg} starts with ${r}`).toBe(false);
  });
});
