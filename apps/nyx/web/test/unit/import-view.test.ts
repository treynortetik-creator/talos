// The pure parts of the import screens: what is checked on the device, what the counts say, how a secret is told, and what each error says.
import { describe, expect, it } from 'vitest';
import { IMPORT_MAX_BYTES, IMPORT_MAX_FILES, checkPicked, heldItem } from '#lib/import.ts';
import { W } from '#lib/words.ts';

describe('what is refused on the device, with no request', () => {
  it('more than 200 MB in all', () => {
    expect(checkPicked([{ size: IMPORT_MAX_BYTES }])).toBeNull();
    expect(checkPicked([{ size: IMPORT_MAX_BYTES + 1 }])).toBe('picked_too_large');
    expect(checkPicked([{ size: IMPORT_MAX_BYTES / 2 }, { size: IMPORT_MAX_BYTES / 2 + 1 }])).toBe('picked_too_large');
  });
  it('more than 5,000 files', () => {
    expect(checkPicked(Array.from({ length: IMPORT_MAX_FILES }, () => ({ size: 1 })))).toBeNull();
    expect(checkPicked(Array.from({ length: IMPORT_MAX_FILES + 1 }, () => ({ size: 1 })))).toBe('too_many_files');
  });
});

describe('a held-back file (it looks like a password or key)', () => {
  it('says the line and the kind in words, and can come in with the secret blanked', () => {
    const h = heldItem({ path: 'Wifi.md', title: null, action: 'refused', reason: 'secret', section: null, secret: [{ line: 4, kind: 'API key' }, { line: 9, kind: 'password line' }] });
    expect(h).toEqual({ releasable: true, blanks: true, note: null, spots: ['Line 4: looks like an API key', 'Line 9: looks like a password'] });
  });
  it('a file only its name looked secret for can come in, and nothing is blanked in it: the label does not say so', () => {
    const h = heldItem({ path: 'Passwords.md', title: null, action: 'refused', reason: 'secret', section: null, secret: [{ line: null, kind: 'file name that says it holds secrets' }] });
    expect(h).toMatchObject({ releasable: true, blanks: false });
    expect(W.import.held.pick('Passwords.md', false)).toBe('Bring back Passwords.md for checking');
    expect(W.import.held.pick('Wifi.md', true)).toBe('Bring back Wifi.md for checking, with its secrets blanked');
  });
  it('never says a value, however the core names the kind', () => {
    expect(W.import.held.spot(2, 'hunter22xyz9')).not.toContain('hunter22xyz9');
  });
});

