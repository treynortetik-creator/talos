// A click or a tap picks the page whose drawn disc is under the click's own position, not the one the library last saw the pointer over. Pure: a fake projector stands in for the camera.
import { describe, expect, it } from 'vitest';
import { pickAt, type PickNode, type Projector } from '#lib/graph/pick.ts';

/** A flat view: a page at (x, y, z) is drawn at (x, y); `dist` is how far it is from the camera, and a unit is `perUnit` pixels at distance 1. */
const flat = (perUnit = 20, dist = (_n: PickNode) => 1): Projector => ({ toScreen: (n) => ({ x: n.x, y: n.y }), distance: dist, perUnit });
const node = (id: number, x: number, y: number, radius = 5): PickNode => ({ id, x, y, z: 0, radius });

describe('picking the page under a click', () => {
  it('is the page whose disc holds the point, by the point alone: no hover is asked about', () => {
    const nodes = [node(1, 100, 100), node(2, 300, 100)];
    expect(pickAt(nodes, flat(), { x: 105, y: 102 })).toBe(1);
    expect(pickAt(nodes, flat(), { x: 296, y: 99 })).toBe(2);
  });
  it('is none (the background) when no disc holds it', () => {
    expect(pickAt([node(1, 100, 100)], flat(), { x: 400, y: 400 })).toBeNull();
    expect(pickAt([], flat(), { x: 1, y: 1 })).toBeNull();
  });
  it('is the nearest centre when two discs overlap', () => {
    const nodes = [node(1, 100, 100, 6), node(2, 110, 100, 6)];
    expect(pickAt(nodes, flat(), { x: 103, y: 100 })).toBe(1);
    expect(pickAt(nodes, flat(), { x: 108, y: 100 })).toBe(2);
    // the same point, the pages the other way round in the list: still the nearest
    expect(pickAt([...nodes].reverse(), flat(), { x: 103, y: 100 })).toBe(1);
  });
  it('reaches as far as the drawn radius: a bigger page near the camera is easier to hit', () => {
    const near = { ...node(1, 100, 100, 5) };
    const reach = (dist: number) => (pickAt([near], flat(20, () => dist), { x: 100 + 30, y: 100 }) === 1);
    expect(reach(1)).toBe(true); // 5 * 20 / 1 = 100 px
    expect(reach(4)).toBe(false); // 5 * 20 / 4 = 25 px
  });
  it('never reaches less than 10 px: a far, small disc can still be tapped', () => {
    const far = node(1, 100, 100, 1);
    const p = flat(20, () => 1000);
    expect(pickAt([far], p, { x: 109, y: 100 })).toBe(1);
    expect(pickAt([far], p, { x: 111, y: 100 })).toBeNull();
  });
  it('does not divide by nothing for a page at the camera', () => {
    expect(pickAt([node(1, 100, 100, 1)], flat(20, () => 0), { x: 100, y: 100 })).toBe(1);
  });
  it('skips a page that has no place yet (the layout has not set it)', () => {
    const bare = { id: 3, x: Number.NaN, y: 0, z: 0, radius: 5 };
    expect(pickAt([bare, node(4, 50, 50)], flat(), { x: 50, y: 50 })).toBe(4);
  });
});
