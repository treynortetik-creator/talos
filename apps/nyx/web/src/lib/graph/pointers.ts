// The orbit controls keep every pointer they saw go down until they see it go up, and record a position only for touch; a release that leaves exactly one pointer reads that
// pointer's position. Two ways that position is missing: a press released where the canvas never heard it (over the panel, outside the window) stays held, and after a page
// drag the graph library itself sends a made-up touch release (pointer 0) that the controls never saw go down. So: a release or a move of a pointer the controls do not hold
// is ignored, a release never leaves a lone pointer without a position, and every new press first drops the held pointers without one (one device cannot press twice).
// The controls go back on the canvas they came on: they capture each press to that element, and the library hears a click only on a release inside its own scene.
// It reaches into private fields of the controls, so it does nothing, harmlessly, when they are not there: check it again on any upgrade of the library.
export interface PointerControls {
  _pointers?: number[];
  _pointerPositions?: Record<number, unknown>;
  _onPointerUp?: (e: { pointerId: number }) => void;
  _onPointerMove?: (e: { pointerId: number }) => void;
  domElement?: HTMLElement | null;
  disconnect(): void;
  connect(el: HTMLElement): void;
}
type Listenable = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

export function guardPointers(c: PointerControls, el: Listenable): () => void {
  const pointers = c._pointers;
  const positions = c._pointerPositions;
  const up = c._onPointerUp;
  const move = c._onPointerMove;
  const canvas = c.domElement;
  if (!Array.isArray(pointers) || typeof positions !== 'object' || positions === null || typeof up !== 'function' || typeof move !== 'function' || !canvas) return () => {};
  const held = (id: number): boolean => pointers.includes(id);
  const drop = (id: number): void => {
    const i = pointers.indexOf(id);
    if (i >= 0) pointers.splice(i, 1);
    delete positions[id];
  };
  c.disconnect(); // the listeners hold the old functions: swap them while nothing listens
  c._onPointerUp = (e) => {
    if (!held(e.pointerId)) return;
    const rest = pointers.filter((id) => id !== e.pointerId);
    if (rest.length === 1 && rest[0] !== undefined && positions[rest[0]] === undefined) drop(rest[0]);
    up.call(c, e);
  };
  c._onPointerMove = (e) => {
    if (held(e.pointerId)) move.call(c, e);
  };
  c.connect(canvas);
  const dropStale = (): void => {
    for (const id of [...pointers]) if (positions[id] === undefined) drop(id);
  };
  el.addEventListener('pointerdown', dropStale, { capture: true });
  return () => el.removeEventListener('pointerdown', dropStale, { capture: true });
}
