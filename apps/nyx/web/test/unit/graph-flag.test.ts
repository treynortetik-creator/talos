import { describe, expect, it } from 'vitest';
import { parseGraphFlag } from '#lib/server/config.ts';

describe('NYX_GRAPH', () => {
  it('is on when unset or empty, and for anything but "off"', () => {
    expect([undefined, '', '  ', 'on', 'ON', 'yes', '1', 'true', 'offf', 'no'].map(parseGraphFlag)).toEqual(Array(10).fill(true));
  });
  it('is off only for "off" (spaces and capitals round it ignored)', () => {
    expect(['off', ' off ', 'OFF', 'Off\n'].map(parseGraphFlag)).toEqual([false, false, false, false]);
  });
});
