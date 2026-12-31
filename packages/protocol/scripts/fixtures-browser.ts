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
  // also here, not in gen-fixtures.ts or fixtures-reads.ts: both are at their size limit. The reply written so far (reply-partial.ts).
  unsigned['reply.partial'] = {
    ...env('reply.partial', 246),
    thread_id: 'general',
    key: 'toolu_01ABCDEFGH',
    text: 'The first two sections are done, and the third is',
    state: 'writing',
  }
  unsigned['reply.open'] = { ...env('reply.open', 247), threads: ['general'], whole: false }
  const signed: Record<string, Frame> = {}
  // the sealed password or key of a private card (secret-card.ts): a fixed made-up seal, not a real one
  const secretRequest = ulid(259)
  signed['secret.give'] = {
    ...env('secret.give', 256),
    request_id: secretRequest,
    card_id: `c_${ulid(257)}`,
    name: 'WEATHER_API_KEY',
    agent: 'General',
    pub: `B${'a'.repeat(86)}`,
    sealed: { v: 1, epk: `B${'b'.repeat(86)}`, iv: 'c'.repeat(16), ct: 'd'.repeat(40) },
    ...owner,
  }
  signed['secret.keys'] = { ...env('secret.keys', 260), request_id: ulid(261), op: 'list', ...owner }
  unsigned['secret.keys_result'] = {
    ...env('secret.keys_result', 262),
    request_id: ulid(261),
    ok: true,
    keys: [
      {
        name: 'WEATHER_API_KEY',
        agent: 'General',
        agent_key: 'general',
        label: 'Weather key',
        reason: 'for your morning brief',
        saved_at: '2026-12-22T12:00:00.000Z',
        path: '/home/alex/.config/talos/app/keys/general/WEATHER_API_KEY',
      },
    ],
  }
  unsigned['secret.result'] = {
    ...env('secret.result', 258),
    request_id: secretRequest,
    card_id: `c_${ulid(257)}`,
    state: 'saved',
    text: 'Saved: Weather key',
  }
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
