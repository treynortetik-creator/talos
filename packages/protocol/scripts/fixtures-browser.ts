// The browser panel (frames-browser.ts): what the owner signs (open, close, input) and what the Mac sends (frames, tabs, closed). Kept apart so gen-fixtures.ts stays under the size budget.
type Frame = Record<string, unknown>

export function browserFixtures({
  env,
  ulid,
  owner,
}: {
  env: (type: string, n: number) => Frame
  ulid: (n: number) => string
  owner: Frame
}): { unsigned: Record<string, Frame>; signed: Record<string, Frame> } {
  const unsigned: Record<string, Frame> = {}
  const signed: Record<string, Frame> = {}
  const browserViewId = `bv_${ulid(250)}`
  const browserTab = 'A1B2C3D4E5F60718293A4B5C6D7E8F90'
  signed['browser.open'] = { ...env('browser.open', 251), view_id: browserViewId, max_w: 1280, max_h: 800, ...owner }
  signed['browser.close'] = { ...env('browser.close', 252), view_id: browserViewId, why: 'closed', ...owner }
  signed['browser.input'] = {
    ...env('browser.input', 253),
    view_id: browserViewId,
    n: 1,
    ev: { type: 'click', x: 640, y: 400, button: 'left', count: 1 },
    ...owner,
  }
  unsigned['browser.ack'] = { ...env('browser.ack', 254), view_id: browserViewId, upto: 7 }
  unsigned['browser.frame'] = {
    ...env('browser.frame', 255),
    view_id: browserViewId,
    seq: 7,
    tab_id: browserTab,
    w: 1280,
    h: 800,
    jpeg: '_9j_4AAQSkZJRgABAQ',
    url: 'https://example.com/',
    title: 'Example Domain',
  }
  unsigned['browser.tabs'] = {
    ...env('browser.tabs', 256),
    view_id: browserViewId,
    tabs: [
      { tab_id: browserTab, url: 'https://example.com/', title: 'Example Domain', active: true },
      { tab_id: 'F0E1D2C3B4A5968778695A4B3C2D1E0F', url: 'about:blank', title: '', active: false },
    ],
  }
  unsigned['browser.install'] = { ...env('browser.install', 259), view_id: browserViewId, pct: 42 }
  unsigned['browser.closed'] = { ...env('browser.closed', 257), view_id: browserViewId, why: 'ended' }
  return { unsigned, signed }
}
