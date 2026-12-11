import { beforeEach, describe, expect, it } from 'vitest';
import { forgetTokens, issue, peek, spend } from '#lib/server/formtoken.ts';

const S = 's'.repeat(64);
const HOUR = 3_600_000;
beforeEach(forgetTokens);
describe('looking at a token without using it', () => {
  it('says what spend would say, and spends nothing', () => {
    const t = issue(S, 'ana', 'bring-x');
    expect(peek(S, 'ana', 'bring-x', t)).toBe('ok');
    expect(peek(S, 'ana', 'bring-x', t)).toBe('ok');
    expect(spend(S, 'ana', 'bring-x', t)).toBe('ok');
    expect(peek(S, 'ana', 'bring-x', t)).toBe('again');
    expect(spend(S, 'ana', 'bring-x', t)).toBe('again');
    for (const bad of [null, '', 'nope', issue(S, 'ben', 'bring-x'), issue(S, 'ana', 'other'), issue('t'.repeat(64), 'ana', 'bring-x')]) expect(peek(S, 'ana', 'bring-x', bad)).toBe('refused');
    expect(peek(S, 'ana', 'bring-x', issue(S, 'ana', 'bring-x', Date.now() - 7 * HOUR))).toBe('refused');
  });
});

describe('the signed, one-use token of a form that is sent once', () => {
  it('is signed for a person and a form, and never the same twice', () => {
    const a = issue(S, 'ana', 'new-team', 1_000);
    expect(a).toMatch(/^[0-9a-f]{16}\.[0-9a-f]{1,12}\.[0-9a-f]{32}$/);
    expect(issue(S, 'ana', 'new-team', 1_000)).not.toBe(a);
  });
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
  it('is kept by person and token, so two people never meet', () => {
    const a = issue(S, 'ana', 'new-team');
    expect(spend(S, 'ana', 'new-team', a)).toBe('ok');
    expect(spend(S, 'ben', 'new-team', issue(S, 'ben', 'new-team'))).toBe('ok');
  });
  it('runs out after six hours (refused), and one dated in the future is refused', () => {
    const t = issue(S, 'ana', 'new-team', 0);
    expect(spend(S, 'ana', 'new-team', t, 6 * HOUR - 1)).toBe('ok');
    expect(spend(S, 'ana', 'new-team', t, 6 * HOUR - 1)).toBe('again');
    expect(spend(S, 'ana', 'new-team', issue(S, 'ana', 'new-team', 0), 6 * HOUR + 1)).toBe('refused');
    expect(spend(S, 'ana', 'new-team', issue(S, 'ana', 'new-team', 10 * HOUR), 0)).toBe('refused');
  });
  it('holds a bounded number of spent tokens', () => {
    const first = issue(S, 'ana', 'new-team', 0);
    expect(spend(S, 'ana', 'new-team', first, 0)).toBe('ok');
    for (let i = 0; i < 5_001; i++) spend(S, 'ana', 'new-team', issue(S, 'ana', 'new-team', 0), 0);
    expect(spend(S, 'ana', 'new-team', first, 0)).toBe('ok'); // the first was let go to make room
  });
});
