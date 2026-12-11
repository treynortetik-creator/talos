// Nyx sign-in through the REAL relay: a Mac registers a pending sign-in (nyx.connect), the owner's browser returns from Nyx to
// GET /oauth/nyx, and the relay hands {code, state, iss} once to that Mac. The relay must never keep or log the code.
import { Writable } from 'node:stream'
import { NYX_PENDING_MAX, NYX_PENDING_TTL_MS, NYX_READ_FEATURE, newUlid } from '@talos-app/protocol'
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '../../src/core/log.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advanceHeard, silentBridge } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

const ISSUER = 'https://nyx.example.com'
const CODE = 'code-secret-qq91'
const state = (c: string) => c.repeat(43)

type Bridge = Awaited<ReturnType<typeof silentBridge>>
let relay: TestRelay | null = null
const bridges: Bridge[] = []
afterEach(async () => {
  for (const b of bridges.splice(0)) if (b.ws.readyState < WebSocket.CLOSING) await b.close().catch(() => undefined)
  await relay?.stop()
  relay = null
})

async function start(opts: { features?: string[]; clock?: ReturnType<typeof fakeClock> } = {}) {
  const lines: string[] = []
  const destination = new Writable({
    write(chunk, _e, cb) {
      lines.push(String(chunk))
      cb()
    },
  })
  const log = createLogger('debug', { hashKey: 'k1', destination })
  relay = await startTestRelay({ log, ...(opts.clock ? { clock: opts.clock } : {}) })
  const bridge = await silentBridge(relay, relay.bridgeKey, 0, opts.features ?? [NYX_READ_FEATURE])
  bridges.push(bridge)
  return { relay, bridge, logs: () => lines.join('') }
}

const connectFrame = (s: string, extra: Record<string, unknown> = {}) => ({
  type: 'nyx.connect',
  id: newUlid(),
  state: s,
  consumer: 'memory',
  client_id: 'client-example',
  issuer: ISSUER,
  ...extra,
})
const ret = (r: TestRelay, q: Record<string, string>) =>
  fetch(`${r.httpBase}/oauth/nyx?${new URLSearchParams(q)}`, { redirect: 'manual' })
const rows = (r: TestRelay) =>
  r.runtime.store.db.prepare('select * from core_nyx_pending').all() as Array<Record<string, unknown>>
/** Every row of every table, as one string: what the relay keeps. */
const everything = (r: TestRelay) => {
  const db = r.runtime.store.db
  const names = db.prepare("select name from sqlite_master where type = 'table'").all() as Array<{ name: string }>
  return names.map((n) => JSON.stringify(db.prepare(`select * from "${n.name}"`).all())).join('\n')
}
async function register(b: Bridge, r: TestRelay, s: string, extra: Record<string, unknown> = {}) {
  b.send(connectFrame(s, extra))
  await b.sync()
  return rows(r).length
}

describe('GET /oauth/nyx', () => {
  it('hands the code once to the Mac that registered the state, then refuses a replay', async () => {
    const { relay, bridge } = await start()
    await register(bridge, relay, state('a'))
    const res = await ret(relay, { state: state('a'), code: CODE, iss: ISSUER })
    expect(res.status).toBe(200)
    await waitFor(() => bridge.count('nyx.callback') === 1, 10_000, 'callback')
    const got = bridge.received.find((f) => f.type === 'nyx.callback')
    expect(got).toMatchObject({ state: state('a'), code: CODE, iss: ISSUER })
    expect(rows(relay)).toEqual([])
    const again = await ret(relay, { state: state('a'), code: CODE, iss: ISSUER })
    expect(again.status).toBe(400)
    await bridge.sync()
    expect(bridge.count('nyx.callback')).toBe(1)
  })

  it('does not spend the state or pass the code on for a HEAD request, and a later GET still works', async () => {
    const { relay, bridge } = await start()
    await register(bridge, relay, state('a'))
    const q = new URLSearchParams({ state: state('a'), code: CODE, iss: ISSUER })
    const head = await fetch(`${relay.httpBase}/oauth/nyx?${q}`, { method: 'HEAD', redirect: 'manual' })
    expect(head.status).toBe(405)
    await bridge.sync()
    expect(bridge.count('nyx.callback')).toBe(0)
    expect(rows(relay).length).toBe(1)
    const res = await ret(relay, { state: state('a'), code: CODE, iss: ISSUER })
    expect(res.status).toBe(200)
    await waitFor(() => bridge.count('nyx.callback') === 1, 10_000, 'callback')
  })

  it('refuses an unknown state', async () => {
    const { relay, bridge } = await start()
    const res = await ret(relay, { state: state('z'), code: CODE, iss: ISSUER })
    expect(res.status).toBe(400)
    await bridge.sync()
    expect(bridge.count('nyx.callback')).toBe(0)
  })

  it('refuses an expired state and sweeps it', async () => {
    const clock = fakeClock()
    const { relay, bridge } = await start({ clock })
    await register(bridge, relay, state('a'))
    await advanceHeard(clock, NYX_PENDING_TTL_MS + 1000, [relay]) // timing-ok: fake clock, past the product's own expiry
    const res = await ret(relay, { state: state('a'), code: CODE, iss: ISSUER })
    expect(res.status).toBe(400)
    await bridge.sync()
    expect(bridge.count('nyx.callback')).toBe(0)
    expect(rows(relay)).toEqual([])
  })

  it('refuses a different issuer and the state is spent', async () => {
    const { relay, bridge } = await start()
    await register(bridge, relay, state('a'))
    const bad = await ret(relay, { state: state('a'), code: CODE, iss: 'https://evil.example.net' })
    expect(bad.status).toBe(400)
    const retry = await ret(relay, { state: state('a'), code: CODE, iss: ISSUER })
    expect(retry.status).toBe(400)
    await bridge.sync()
    expect(bridge.count('nyx.callback')).toBe(0)
    expect(rows(relay)).toEqual([])
  })

  it('never delivers a state registered under another workspace to the connected Mac', async () => {
    const { relay, bridge } = await start()
    await register(bridge, relay, state('q'))
    // the same row, as if another Mac's key had registered it
    relay.runtime.store.db.prepare("update core_nyx_pending set workspace = 'other-key'").run()
    const res = await ret(relay, { state: state('q'), code: CODE, iss: ISSUER })
    expect(res.status).toBe(400)
    await bridge.sync()
    expect(bridge.count('nyx.callback')).toBe(0)
  })

  it('fails cleanly with the Mac offline and keeps no code', async () => {
    const { relay, bridge, logs } = await start()
    await register(bridge, relay, state('a'))
    await bridge.close()
    await waitFor(() => !relay.runtime.hub.bridgeOnline(), 10_000, 'bridge gone')
    const res = await ret(relay, { state: state('a'), code: CODE, iss: ISSUER })
    expect(res.status).toBe(503)
    expect(rows(relay)).toEqual([])
    expect(everything(relay)).not.toContain(CODE)
    expect(logs()).not.toContain(CODE)
  })

  it('keeps no code, raw state or verifier in the store or the logs', async () => {
    const { relay, bridge, logs } = await start()
    await register(bridge, relay, state('a'))
    expect(everything(relay)).not.toContain(state('a'))
    await ret(relay, { state: state('a'), code: CODE, iss: ISSUER })
    await waitFor(() => bridge.count('nyx.callback') === 1, 10_000, 'callback')
    await ret(relay, { state: state('b'), code: CODE, iss: ISSUER }) // refused: also logged nowhere
    expect(everything(relay)).not.toContain(CODE)
    expect(logs()).not.toContain(CODE)
    expect(logs()).not.toContain(state('a'))
  })

  it('answers a fixed page and reflects none of the input', async () => {
    const { relay, bridge } = await start()
    await register(bridge, relay, state('a'))
    const evil = '"><script>alert(1)</script>'
    for (const q of [
      { state: state('a'), code: evil, iss: ISSUER },
      { state: evil, code: evil, iss: evil },
    ]) {
      const res = await ret(relay, q)
      const body = await res.text()
      expect(body).not.toContain('script')
      expect(body).not.toContain(evil)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    }
  })

  it('a denial from Nyx clears the pending sign-in and tells the Mac nothing', async () => {
    const { relay, bridge } = await start()
    await register(bridge, relay, state('a'))
    const res = await ret(relay, { state: state('a'), error: 'access_denied', iss: ISSUER })
    expect(res.status).toBe(400)
    expect(rows(relay)).toEqual([])
    await bridge.sync()
    expect(bridge.count('nyx.callback')).toBe(0)
  })
})

describe('nyx.connect', () => {
  it('is refused from a Mac that does not list nyx-read/1', async () => {
    const { relay, bridge } = await start({ features: [] })
    expect(await register(bridge, relay, state('a'))).toBe(0)
    expect(bridge.received.some((f) => f.type === 'error')).toBe(true)
  })

  it('keeps one row per state: a second connect with the same state is refused and changes nothing', async () => {
    const { relay, bridge } = await start()
    await register(bridge, relay, state('a'))
    expect(await register(bridge, relay, state('a'), { consumer: 'other' })).toBe(1)
    expect(rows(relay)[0]?.consumer).toBe('memory')
    expect(bridge.received.some((f) => f.type === 'error')).toBe(true)
  })

  it('stops a flood: at most NYX_PENDING_MAX waiting, the next is refused with an error', async () => {
    const { relay, bridge } = await start()
    for (let i = 0; i < NYX_PENDING_MAX; i++) await register(bridge, relay, String.fromCharCode(65 + i).repeat(43))
    expect(rows(relay).length).toBe(NYX_PENDING_MAX)
    expect(await register(bridge, relay, state('z'))).toBe(NYX_PENDING_MAX)
    expect(bridge.received.some((f) => f.type === 'error' && f.code === 'rate_limited')).toBe(true)
  })

  it('does not count expired rows against the cap', async () => {
    const clock = fakeClock()
    const { relay, bridge } = await start({ clock })
    for (let i = 0; i < NYX_PENDING_MAX; i++) await register(bridge, relay, String.fromCharCode(65 + i).repeat(43))
    await advanceHeard(clock, NYX_PENDING_TTL_MS + 1000, [relay]) // timing-ok: fake clock, past the product's own expiry
    expect(await register(bridge, relay, state('z'))).toBe(1)
  })
})
