// @vitest-environment node
// The resume race: the page comes back after a long absence, the probe of the old socket is out, and a second socket is
// dialled beside it. Whichever proves the link first (the pong of the probe, or the new socket's `ready`) stays; the other is
// closed. Fake sockets and fake timers: time moves only when a test moves it (socket-probe.test.ts has the probe itself).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HANDSHAKE_GIVE_UP_MS,
  RESUME_RACE_AFTER_MS,
  RESUME_RACE_GRACE_MS,
  WAKE_PROBE_MS,
} from '../src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'
import { FakeWs, resetFakeSockets, sentOn } from './helpers/fake-ws.ts'

const win = new EventTarget()
const doc = new EventTarget()
const g = globalThis as Record<string, unknown>
beforeAll(() => {
  g.window = win
  g.document = doc
})
afterAll(() => {
  g.window = undefined
  g.document = undefined
})

let sockets: FakeWs[]
let client: SocketClient
let online = true
let visible = true

beforeEach(async () => {
  sockets = resetFakeSockets()
  online = true
  visible = true
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://fake.invalid/ws',
    WebSocketImpl: FakeWs as unknown as typeof WebSocket,
    backoff: { baseMs: 1000, maxMs: 30_000, random: () => 0.5 },
    isOnline: () => online,
    isVisible: () => visible,
    now: () => Date.now(),
    fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  sockets[0]?.up()
})
afterEach(() => {
  client.close()
  vi.useRealTimers()
})

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const hellos = () => sentOn('hello').length
const pings = () => sentOn('ping').length
const wait = () => (client.meta.getState().retryAt ?? 0) - Date.now()
const visibility = () => doc.dispatchEvent(new Event('visibilitychange'))
/** The phone is locked for `ms`, then the page is shown again. */
async function sleepThenShow(ms: number) {
  visible = false
  visibility()
  await advance(ms)
  visible = true
  visibility()
}
/** Back after a long absence, and the grace has passed with no pong: the candidate is dialled. */
async function raced(ms: number) {
  await sleepThenShow(ms)
  await advance(RESUME_RACE_GRACE_MS)
}
const messageTexts = (s: FakeWs) => s.of('message').map((f) => f.text)

describe('the old socket is dead: the new one wins before the probe gives up', () => {
  it('opens a second socket beside the probe, takes over on its ready, and closes the old one', async () => {
    const old = sockets[0] as FakeWs
    await raced(RESUME_RACE_AFTER_MS * 6)
    expect(pings()).toBe(1)
    expect(sockets).toHaveLength(2) // dialled at once, with the probe still out
    const cand = sockets[1] as FakeWs
    expect(old.closeCalls).toBe(0) // the old one is judged by its probe, not yet by the new dial
    await advance(1000)
    cand.up()
    expect(client.store.getState().connection).toBe('online')
    expect(old.closeCalls).toBe(1)
    expect(cand.closeCalls).toBe(0)
    expect(hellos()).toBe(2) // the old session's and this one's: one live
    // the probe's timer ended with the old socket: nothing more happens at its deadline
    await advance(WAKE_PROBE_MS * 3)
    expect(sockets).toHaveLength(2)
    expect(cand.closeCalls).toBe(0)
    expect(client.store.getState().connection).toBe('online')
  })

  it('the winner carries the unacked message once, and one queued meanwhile once', async () => {
    const old = sockets[0] as FakeWs
    await client.sendMessage({ threadId: 'general', text: 'written to the dying socket' })
    expect(messageTexts(old)).toEqual(['written to the dying socket'])
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    cand.open()
    await client.sendMessage({ threadId: 'general', text: 'queued during the race' })
    cand.ready()
    await advance(0)
    expect(messageTexts(cand).sort()).toEqual(['queued during the race', 'written to the dying socket'])
    await advance(WAKE_PROBE_MS * 3)
    expect(messageTexts(cand)).toHaveLength(2) // nothing is sent again later
  })

  it('the probe deadline passes while the candidate is still dialling: it is kept as the dial, not killed', async () => {
    const old = sockets[0] as FakeWs
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    await advance(WAKE_PROBE_MS - RESUME_RACE_GRACE_MS)
    expect(old.closeCalls).toBe(1)
    expect(cand.closeCalls).toBe(0)
    expect(sockets).toHaveLength(2) // no fresh dial
    expect(client.store.getState().connection).toBe('connecting')
    cand.up()
    expect(client.store.getState().connection).toBe('online')
    expect(hellos()).toBe(2)
  })

  it('an adopted candidate keeps its own handshake limit: not ready in time, it is given up on', async () => {
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    await advance(WAKE_PROBE_MS - RESUME_RACE_GRACE_MS) // adopted here; it was dialled RESUME_RACE_GRACE_MS after the show
    await advance(HANDSHAKE_GIVE_UP_MS - WAKE_PROBE_MS + RESUME_RACE_GRACE_MS - 1)
    expect(cand.closeCalls).toBe(0)
    await advance(1)
    expect(cand.closeCalls).toBe(1)
  })

  it('the old socket closing for real (1006) while the candidate is still connecting hands the dial to it', async () => {
    const old = sockets[0] as FakeWs
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    await client.sendMessage({ threadId: 'general', text: 'in flight' })
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs // still CONNECTING: it has not opened
    expect(cand.readyState).toBe(0)
    old.fail(1006)
    expect(sockets).toHaveLength(2) // no fresh dial
    expect(cand.closeCalls).toBe(0)
    expect(client.meta.getState().retryAt).toBeNull() // no backoff wait
    expect(client.store.getState().connection).toBe('connecting')
    cand.up() // the hello goes out once it opens
    await advance(0)
    expect(cand.of('hello')).toHaveLength(1)
    expect(messageTexts(cand)).toEqual(['in flight']) // once
    expect(client.store.getState().connection).toBe('online')
    await advance(WAKE_PROBE_MS * 3)
    expect(sockets).toHaveLength(2)
    expect(messageTexts(cand)).toHaveLength(1)
    expect(log.mock.calls.filter((x) => String(x[0]).includes('relay link closed'))).toHaveLength(0)
    log.mockRestore()
  })

  it('a candidate that already closed is not adopted: the old one closing dials fresh with the backoff', async () => {
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    cand.open()
    cand.fail(1006)
    sockets[0]?.fail(1006)
    expect(sockets).toHaveLength(2)
    expect(client.store.getState().connection).toBe('unreachable')
    await advance(1500)
    expect(sockets).toHaveLength(3)
  })
})

describe('a candidate that is already closing is not adopted', () => {
  it('the old socket closing then dials fresh through the backoff, and the closing one is let go', async () => {
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    cand.open()
    cand.readyState = 2 // the relay began a close; its close event has not come
    sockets[0]?.fail(1006)
    expect(cand.closeCalls).toBe(1)
    expect(client.store.getState().connection).toBe('unreachable')
    await advance(1500)
    expect(sockets).toHaveLength(3)
  })
})

describe('the candidate waits a short grace for the probe', () => {
  it('a pong inside the grace means no candidate is ever dialled', async () => {
    await sleepThenShow(RESUME_RACE_AFTER_MS * 6)
    expect(sockets).toHaveLength(1)
    await advance(RESUME_RACE_GRACE_MS - 1)
    sockets[0]?.pong()
    await advance(WAKE_PROBE_MS * 3)
    expect(sockets).toHaveLength(1)
    expect(sockets[0]?.closeCalls).toBe(0)
  })

  it('no pong: the candidate is dialled at the grace mark, and wins well before the probe deadline', async () => {
    await sleepThenShow(RESUME_RACE_AFTER_MS * 6)
    await advance(RESUME_RACE_GRACE_MS - 1)
    expect(sockets).toHaveLength(1)
    await advance(1)
    expect(sockets).toHaveLength(2)
    await advance(500)
    ;(sockets[1] as FakeWs).up()
    expect(client.store.getState().connection).toBe('online')
    expect(sockets[0]?.closeCalls).toBe(1)
    expect(RESUME_RACE_GRACE_MS + 500).toBeLessThan(WAKE_PROBE_MS / 2)
  })

  it('an online probe already out does not swallow the long absence that follows', async () => {
    visible = false
    visibility()
    await advance(55_000)
    win.dispatchEvent(new Event('online')) // the probe goes out while the page is still hidden
    await advance(3000)
    visible = true
    visibility() // back after 58 s: the probe is already pending
    expect(pings()).toBe(1)
    await advance(RESUME_RACE_GRACE_MS)
    expect(sockets).toHaveLength(2)
  })
})

describe('the old socket is alive: the probe wins', () => {
  it('its pong closes the new socket; a late ready on it changes nothing', async () => {
    const old = sockets[0] as FakeWs
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    cand.open()
    old.pong()
    expect(cand.closeCalls).toBe(1)
    expect(old.closeCalls).toBe(0)
    cand.ready() // the browser still delivers what was already on its way
    await advance(WAKE_PROBE_MS * 3)
    expect(old.closeCalls).toBe(0)
    expect(sockets).toHaveLength(2)
    expect(cand.of('message')).toHaveLength(0)
    expect(client.store.getState().connection).toBe('online')
    await client.sendMessage({ threadId: 'general', text: 'after the race' })
    expect(messageTexts(old)).toEqual(['after the race'])
    expect(cand.of('message')).toHaveLength(0)
  })
})

describe('only a ready proves the new socket', () => {
  it('another frame on it does not take over from the old socket', async () => {
    const old = sockets[0] as FakeWs
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    cand.open()
    cand.deliver('presence', { bridge_online: true, last_seen: new Date().toISOString(), queue_depth: 0 })
    expect(old.closeCalls).toBe(0)
    expect(cand.closeCalls).toBe(0)
    old.pong()
    expect(cand.closeCalls).toBe(1)
    expect(old.closeCalls).toBe(0)
  })
})

describe.each([
  ['the pong first', true],
  ['the ready first', false],
])('both answer: %s', (_name, pongFirst) => {
  it('exactly one socket is kept, and the unacked message goes out once on it', async () => {
    const old = sockets[0] as FakeWs
    await client.sendMessage({ threadId: 'general', text: 'in flight' })
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    cand.open()
    if (pongFirst) {
      old.pong()
      cand.ready()
    } else {
      cand.ready()
      old.pong()
    }
    await advance(WAKE_PROBE_MS * 3)
    const kept = pongFirst ? old : cand
    const lost = pongFirst ? cand : old
    expect(kept.closeCalls).toBe(0)
    expect(lost.closeCalls).toBe(1)
    expect(sockets).toHaveLength(2)
    expect(messageTexts(kept)).toEqual(['in flight']) // once
    expect(lost.of('message')).toHaveLength(pongFirst ? 0 : 1) // the old one had it from before; the new one has none
    expect(client.store.getState().connection).toBe('online')
  })
})

describe('a short absence does not churn sockets', () => {
  it('hidden for less than RESUME_RACE_AFTER_MS: one probe, no second socket', async () => {
    await sleepThenShow(RESUME_RACE_AFTER_MS - 1)
    expect(pings()).toBe(1)
    expect(sockets).toHaveLength(1)
    sockets[0]?.pong()
    await advance(WAKE_PROBE_MS * 3)
    expect(sockets).toHaveLength(1)
    expect(sockets[0]?.closeCalls).toBe(0)
  })

  it('exactly RESUME_RACE_AFTER_MS hidden does race', async () => {
    await raced(RESUME_RACE_AFTER_MS)
    expect(sockets).toHaveLength(2)
  })

  it('coming back to the front, focus and a restored page together dial one candidate', async () => {
    visible = false
    visibility()
    await advance(RESUME_RACE_AFTER_MS * 2)
    visible = true
    visibility()
    win.dispatchEvent(new Event('focus'))
    win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    expect(pings()).toBe(1)
    await advance(RESUME_RACE_GRACE_MS)
    expect(sockets).toHaveLength(2)
  })

  it('a page restored from the back-forward cache after a long absence races', async () => {
    visible = false
    visibility()
    await advance(RESUME_RACE_AFTER_MS * 2)
    visible = true // the page is back; only its pageshow has reached the client
    win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    await advance(RESUME_RACE_GRACE_MS)
    expect(sockets).toHaveLength(2)
  })

  it('the network coming back, or a focus with no absence, only probes', async () => {
    win.dispatchEvent(new Event('online'))
    win.dispatchEvent(new Event('focus'))
    expect(pings()).toBe(1)
    expect(sockets).toHaveLength(1)
  })

  it('a long absence is counted once: a later focus is a short one', async () => {
    await sleepThenShow(RESUME_RACE_AFTER_MS * 2)
    sockets[0]?.pong()
    await advance(WAKE_PROBE_MS)
    win.dispatchEvent(new Event('focus'))
    await advance(RESUME_RACE_GRACE_MS)
    expect(sockets).toHaveLength(1)
  })

  it('offline at the time: no candidate is dialled', async () => {
    online = false
    await raced(RESUME_RACE_AFTER_MS * 2)
    expect(sockets).toHaveLength(1)
    expect(client.store.getState().connection).toBe('online') // the probe's own rules decide, not the missing network
  })
})

describe('the reconnect rules still hold', () => {
  it('a promoted socket closed with 1012 redials on the short restart delay', async () => {
    await raced(RESUME_RACE_AFTER_MS * 2)
    const cand = sockets[1] as FakeWs
    cand.up()
    cand.fail(1012) // it is the current socket now: the restart rule applies to it
    await advance(800) // 250..750 ms
    expect(sockets).toHaveLength(3)
  })

  it('a ready socket closed with 1012 while a candidate dials opens the restart window for the adopted one', async () => {
    await raced(RESUME_RACE_AFTER_MS * 2)
    const cand = sockets[1] as FakeWs
    cand.open()
    sockets[0]?.fail(1012) // the relay deploys mid-race: the candidate is adopted
    cand.fail(1006) // and the restart drops it before it is ready
    await advance(800) // the restart rule's short delay (250..750 ms), not the backoff
    expect(sockets).toHaveLength(3)
    expect(client.store.getState().connection).toBe('connecting')
  })

  it('a candidate that fails before it is ready leaves the old probe alone and the backoff untouched', async () => {
    await raced(RESUME_RACE_AFTER_MS * 2)
    const cand = sockets[1] as FakeWs
    cand.open()
    cand.fail(1012) // a relay restarting at the moment of the dial
    await advance(WAKE_PROBE_MS - RESUME_RACE_GRACE_MS - 1)
    expect(sockets).toHaveLength(2) // no redial of its own
    expect(client.meta.getState().retryAt).toBeNull()
    await advance(1)
    expect(sockets).toHaveLength(3) // the dead old socket is replaced as before
    expect(cand.closeCalls).toBe(0) // the one that failed is forgotten, not closed again
    sockets[2]?.fail(1006)
    expect(wait()).toBe(1000) // first backoff step: the race did not grow it
  })

  it.each([4401, 4403])(
    'a candidate refused with %i ends the session now: offline, authFailed, the old socket let go',
    async (code) => {
      const old = sockets[0] as FakeWs
      await raced(RESUME_RACE_AFTER_MS * 2)
      ;(sockets[1] as FakeWs).fail(code, 'session ended')
      expect(client.meta.getState().authFailed).toBe(true)
      expect(client.meta.getState().authReason).toBe('session ended')
      expect(client.store.getState().connection).toBe('offline')
      expect(old.closeCalls).toBe(1)
      await advance(WAKE_PROBE_MS * 3)
      expect(sockets).toHaveLength(2) // nothing dials again
      expect(client.store.getState().connection).toBe('offline')
    },
  )

  it('another close code on a candidate is not a drop; the old socket decides alone', async () => {
    await raced(RESUME_RACE_AFTER_MS * 2)
    ;(sockets[1] as FakeWs).fail(1006)
    sockets[0]?.pong()
    expect(client.store.getState().connection).toBe('online')
    expect(client.meta.getState().lastCloseCode).toBeNull()
    expect(client.meta.getState().authFailed).toBe(false)
  })

  it('the promoted socket drops like any other: backoff redial after a plain close', async () => {
    await raced(RESUME_RACE_AFTER_MS * 2)
    const cand = sockets[1] as FakeWs
    cand.up()
    cand.fail(1006)
    expect(client.store.getState().connection).toBe('unreachable')
    await advance(1500)
    expect(sockets).toHaveLength(3)
  })
})

describe('nothing is left behind', () => {
  it('a candidate that is not ready within the handshake limit is closed, the probe still pending', async () => {
    client.close()
    sockets = resetFakeSockets()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { baseMs: 1000, maxMs: 30_000, random: () => 0.5 },
      isOnline: () => online,
      isVisible: () => visible,
      now: () => Date.now(),
      handshakeGiveUpMs: 3000,
      fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    sockets[0]?.up()
    await raced(RESUME_RACE_AFTER_MS * 2)
    const cand = sockets[1] as FakeWs
    await advance(2999)
    expect(cand.closeCalls).toBe(0)
    await advance(1)
    expect(cand.closeCalls).toBe(1)
    expect(sockets).toHaveLength(2) // the probe (10 s) is still the old socket's judge
  })

  it('close() with a candidate in flight closes it and leaves no timer', async () => {
    await raced(RESUME_RACE_AFTER_MS * 2)
    const cand = sockets[1] as FakeWs
    client.close()
    expect(cand.closeCalls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
