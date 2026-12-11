import { describe, expect, it } from 'vitest';
import { deviceKey } from '#lib/server/devicekey.ts';

describe('the key a draft kept on a device is filed under', () => {
  it('is the same for the same person and secret, and 24 hex characters', () => {
    expect(deviceKey('s1', 'person-1')).toBe(deviceKey('s1', 'person-1'));
    expect(deviceKey('s1', 'person-1')).toMatch(/^[0-9a-f]{24}$/);
  });
  it('differs by person and by secret, so it cannot be worked out without the secret', () => {
    expect(new Set([deviceKey('s1', 'person-1'), deviceKey('s1', 'person-2'), deviceKey('s2', 'person-1')]).size).toBe(3);
  });
  it('does not contain the person\'s id', () => {
    expect(deviceKey('s1', 'person-demo-4d21')).not.toContain('4d21');
  });
});
