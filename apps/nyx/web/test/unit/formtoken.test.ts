import { beforeEach, describe, expect, it } from 'vitest';
import { forgetTokens, issue, spend } from '#lib/server/formtoken.ts';

const S = 's'.repeat(64);
beforeEach(forgetTokens);

describe('the signed, one-use token of a form that is sent once', () => {
  it('is spent by its first use, and a second use of it is "again"', () => {
    const t = issue(S, 'ana', 'new-team');
    expect(spend(S, 'ana', 'new-team', t)).toBe('ok');
    expect(spend(S, 'ana', 'new-team', t)).toBe('again');
    expect(spend(S, 'ana', 'new-team', issue(S, 'ana', 'new-team'))).toBe('ok');
  });
  it('no token, a made-up one, another person\'s, another form\'s, another server\'s: refused, and nothing is spent', () => {
    const t = issue(S, 'ana', 'new-team');
    for (const v of [undefined, null, '', 'nope', 5, {}, 'a'.repeat(32), `${'0'.repeat(16)}.1.${'0'.repeat(32)}`]) expect(spend(S, 'ana', 'new-team', v), String(v)).toBe('refused');
    expect(spend(S, 'ben', 'new-team', t)).toBe('refused');
    expect(spend(S, 'ana', 'new-company', t)).toBe('refused');
    expect(spend('t'.repeat(64), 'ana', 'new-team', t)).toBe('refused');
    // a token with a changed time or nonce is not the one that was signed
    const [n, time, mac] = t.split('.') as [string, string, string];
    expect(spend(S, 'ana', 'new-team', `${n}.${(parseInt(time, 16) + 1).toString(16)}.${mac}`)).toBe('refused');
    expect(spend(S, 'ana', 'new-team', `${'1'.repeat(16)}.${time}.${mac}`)).toBe('refused');
    expect(spend(S, 'ana', 'new-team', t)).toBe('ok'); // (none of that spent it)
  });
});
