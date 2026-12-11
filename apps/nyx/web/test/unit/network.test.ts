import { describe, expect, it } from 'vitest';
import { isNetworkFailure } from '#lib/network.ts';

describe('what counts as the network being gone', () => {
  it('is each browser\'s own message, and nothing that only resembles it', () => {
    for (const m of ['Failed to fetch', 'network error', 'Load failed', 'Load failed (localhost)', 'NetworkError when attempting to fetch resource.', 'The network connection was lost.', 'The Internet connection appears to be offline.'])
      expect(isNetworkFailure(new TypeError(m)), m).toBe(true);
    for (const m of ['Failed to fetch dynamically imported module: /x.js', 'Importing a module script failed.', "Cannot read properties of undefined (reading 'network')", 'fetch is not a function', 'network', 'a network error here', ''])
      expect(isNetworkFailure(new TypeError(m)), m).toBe(false);
    for (const e of [new Error('Failed to fetch'), new SyntaxError('Load failed'), 'Failed to fetch', null, undefined, { message: 'Failed to fetch' }])
      expect(isNetworkFailure(e)).toBe(false);
  });
});
