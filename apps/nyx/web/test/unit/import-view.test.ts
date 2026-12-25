// The pure parts of the import screens: what is checked on the device, what the counts say, how a secret is told, and what each error says.
import { describe, expect, it } from 'vitest';
import { W } from '#lib/words.ts';

describe('a held-back file (it looks like a password or key)', () => {
  it('never says a value, however the core names the kind', () => {
    expect(W.import.held.spot(2, 'hunter22xyz9')).not.toContain('hunter22xyz9');
  });
});

