// The orbit controls keep every pointer they saw go down until they see it go up. A release they never saw (over the panel, outside the window), or the made-up release the
// library sends after a page drag, leaves a stale pointer that breaks the next gesture. The guard drops stale pointers and ignores releases of pointers the controls do not hold.
// It reaches into private fields of the controls, so it does nothing, harmlessly, when they are not there (a new version of the library).
import { describe, expect, it } from 'vitest';
import { guardPointers, type PointerControls } from '#lib/graph/pointers.ts';

type Ev = { pointerId: number };
/** A target that records its listeners, and fires them. */
const target = () => {
  const l: Record<string, ((e: unknown) => void)[]> = {};
  return {
    addEventListener: (t: string, f: (e: unknown) => void) => void (l[t] ??= []).push(f),
    removeEventListener: (t: string, f: (e: unknown) => void) => void (l[t] = (l[t] ?? []).filter((x) => x !== f)),
    fire: (t: string, e: unknown) => (l[t] ?? []).forEach((f) => f(e)),
    count: (t: string) => (l[t] ?? []).length,
  };
};
/** The controls as the library keeps them: held pointers, positions only for touch, a release that reads the one left. */
function controls(): PointerControls & { log: string[]; read: number[] } {
  const c: PointerControls & { log: string[]; read: number[] } = {
    _pointers: [], _pointerPositions: {}, log: [], read: [],
    _onPointerUp(e: Ev) {
      c.log.push(`up ${e.pointerId}`);
      c._pointers!.splice(c._pointers!.indexOf(e.pointerId), 1);
      const left = c._pointers![0];
      if (c._pointers!.length === 1 && left !== undefined) c.read.push(left); // (reads the lone pointer's position: undefined for a mouse)
    },
    _onPointerMove(e: Ev) {
      c.log.push(`move ${e.pointerId}`);
    },
    domElement: {} as HTMLElement,
    disconnect() {
      c.log.push('disconnect');
    },
    connect() {
      c.log.push('connect');
    },
  };
  return c;
}

describe('the pointer guard', () => {
  it('ignores a release of a pointer the controls do not hold (the library\'s made-up release after a drag)', () => {
    const c = controls();
    const el = target();
    guardPointers(c, el);
    c._pointers!.push(5);
    c._onPointerUp!({ pointerId: 0 });
    expect(c._pointers).toEqual([5]);
    expect(c.log).not.toContain('up 0');
  });
  it('lets a release of a held pointer through, and never leaves a lone pointer with no position', () => {
    const c = controls();
    guardPointers(c, target());
    c._pointers!.push(1, 2);
    c._pointerPositions![1] = { x: 1, y: 1 }; // touch 1 has a position; touch 2 (a stale mouse) has none
    c._onPointerUp!({ pointerId: 1 });
    // pointer 2 is left alone and has no position: dropped, so the controls never read it
    expect(c._pointers).toEqual([]);
    expect(c.read).toEqual([]);
  });
  it('keeps a lone pointer that has a position (a touch still down)', () => {
    const c = controls();
    guardPointers(c, target());
    c._pointers!.push(1, 2);
    c._pointerPositions![1] = { x: 1, y: 1 };
    c._pointerPositions![2] = { x: 2, y: 2 };
    c._onPointerUp!({ pointerId: 1 });
    expect(c._pointers).toEqual([2]);
    expect(c.read).toEqual([2]);
  });
  it('drops every held pointer that has no position at each new press (a mouse or pen release that was missed)', () => {
    const c = controls();
    const el = target();
    guardPointers(c, el);
    c._pointers!.push(1, 7);
    c._pointerPositions![7] = { x: 0, y: 0 };
    el.fire('pointerdown', { pointerId: 9 });
    expect(c._pointers).toEqual([7]);
  });
  it('moves of a pointer the controls do not hold are ignored', () => {
    const c = controls();
    guardPointers(c, target());
    c._pointers!.push(3);
    c._onPointerMove!({ pointerId: 4 });
    c._onPointerMove!({ pointerId: 3 });
    expect(c.log.filter((l) => l.startsWith('move'))).toEqual(['move 3']);
  });
  it('takes the controls off and on again while it swaps their functions (they hold the old ones)', () => {
    const c = controls();
    guardPointers(c, target());
    expect(c.log).toEqual(['disconnect', 'connect']);
  });
  it('stops listening when it is torn down', () => {
    const c = controls();
    const el = target();
    const off = guardPointers(c, el);
    expect(el.count('pointerdown')).toBe(1);
    off();
    expect(el.count('pointerdown')).toBe(0);
  });
  it('does nothing when the controls are not the ones it knows (a field is missing), and says so by changing nothing', () => {
    const el = target();
    for (const broken of [{}, { _pointers: [] }, { _pointers: [], _onPointerUp: () => {} }, { _pointers: 'x', _onPointerUp: () => {}, _onPointerMove: () => {} }] as unknown as PointerControls[]) {
      const before = JSON.stringify(Object.keys(broken));
      const off = guardPointers(broken, el);
      expect(JSON.stringify(Object.keys(broken))).toBe(before);
      off();
    }
    expect(el.count('pointerdown')).toBe(0);
  });
  it('does nothing when the controls have no canvas yet', () => {
    const c = controls();
    c.domElement = null;
    const el = target();
    guardPointers(c, el);
    expect(c.log).toEqual([]);
    expect(el.count('pointerdown')).toBe(0);
  });
});
