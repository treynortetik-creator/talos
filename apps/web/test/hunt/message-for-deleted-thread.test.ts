// @vitest-environment jsdom
// The phone is offline and holds a message for a thread the owner archives and deletes in the browser meanwhile. Back online
// the message goes out and the Mac refuses it. The word of that must be where the owner can read it, not in the deleted thread.
import { type FakeBridge, mkFrame, NodeWebSocket, t, waitFor as until } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../../relay/src/core/default-config.ts'
import { startTestRelay, type TestRelay } from '../../../relay/test/core/harness.ts'
import { kit } from '../../../relay/test/core/helpers.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'

// The relay finds its migrations with `new URL(..., import.meta.url)`, which the web build rewrites to an address of the page.
vi.mock('node:url', async (orig) => {
  const real = await orig<typeof import('node:url')>()
  const fileURLToPath = (u: string | URL) => {
    const s = String(u)
    if (s.startsWith('file:')) return real.fileURLToPath(s)
    const p = decodeURIComponent(new real.URL(s, 'http://x').pathname).replace(/^\/@fs/, '')
    return p.startsWith('/home') || p.startsWith('/Users')
      ? p
      : real.fileURLToPath(new real.URL(`../..${p}`, `file://${process.cwd()}/apps/x/`))
  }
  return { ...real, default: { ...real, fileURLToPath }, fileURLToPath }
})

let r: TestRelay
let mac: FakeBridge
const clients: SocketClient[] = []
const general = DEFAULT_AGENT_CONFIG.threads.find((t) => t.id === 'general')!
const trip = { ...general, id: 'trip', name: 'Trip', kind: 'agent' as const, order: 9 }
const config = (rev: number, extra: unknown[] = []) => ({
  ...DEFAULT_AGENT_CONFIG,
  rev,
  threads: [...DEFAULT_AGENT_CONFIG.threads, ...extra],
})
const sync = (rev: number, extra: unknown[] = []) =>
  mac.send(mkFrame('config.sync', { rev, config: config(rev, extra) }) as never)
const reply = (thread_id: string, text: string) => mac.reply(thread_id, text)

beforeEach(async () => {
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  Element.prototype.scrollIntoView = () => {}
  r = await startTestRelay()
  mac = await kit(r).bridge({ autoReply: false }).connect()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ signed_in: true, device_pinned: true })),
  )
})
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  await mac.close()
  await r.stop()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

const gate = { up: true }
const realFetch = globalThis.fetch
function device(storage: Storage): SocketClient {
  class WS extends NodeWebSocket {
    constructor(url: string) {
      super(gate.up ? url : 'ws://127.0.0.1:1/ws', { headers: r.appHeaders })
    }
  }
  const c = createSocketClient({
    storage,
    wsUrl: `${r.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
    WebSocketImpl: WS as unknown as typeof WebSocket,
  })
  clients.push(c)
  return c
}

/** Every line the owner can read: rows of threads in the list (archived ones included). */
const readable = (c: SocketClient) => {
  const s = c.store.getState()
  return s.threads.flatMap((t) => (s.messages[t.id] ?? []).map((m) => `${t.id}: ${m.text}`))
}

async function run(deleted: boolean) {
  gate.up = true
  sync(1, [trip])
  await until(() => r.runtime.store.getConfig()?.rev === 1, 8000, 'relay config')
  const phoneStore = createMemoryStorage()
  const p = device(phoneStore)
  mac.pin((await p.ensureDevice()) as never)
  await p.start({ pinned: true })
  await until(() => p.store.getState().threads.some((t) => t.id === 'trip'), 8000, 'phone has the thread')
  // the browser, which holds the thread too
  const b = device(createMemoryStorage())
  await b.ensureDevice()
  await b.start({ pinned: true })
  await until(() => b.store.getState().connection === 'online', 8000, 'the browser is online')
  reply('trip', 'Which train?')
  await until(() => p.store.getState().lastSeq > 0, 8000, 'a seq')
  await until(() => b.store.getState().lastSeq > 0, 8000, 'the browser has a seq')

  // the phone loses its link; the owner writes in the thread
  gate.up = false
  const { apps } = r.runtime.hub as unknown as { apps: Map<string, { conn: { close(code: number): void } }> }
  for (const a of apps.values()) a.conn.close(1001)
  await until(() => p.store.getState().connection !== 'online', 8000, 'phone offline')
  const sent = await p.sendMessage({ threadId: 'trip', text: 'Take the 9:40 and book two seats' })
  expect(sent.state).toBe('queued')

  // the browser archives and deletes the thread meanwhile: what the Mac sends for that
  if (deleted) {
    sync(2, [{ ...trip, archived: true }])
    mac.send(mkFrame('config.sync', { rev: 3, config: { ...config(3), deleted_threads: ['trip'] } }) as never)
    await until(() => r.runtime.store.getConfig()?.rev === 3, 8000, 'relay config without the thread')
  }

  gate.up = true
  await until(() => p.store.getState().connection === 'online', 8000, 'phone back')
  await until(() => mac.notified.some((f) => f.type === 'message'), 8000, 'the message reached the Mac')
  const f = mac.notified.find((x) => x.type === 'message') as { id: string }
  // inbound-messages.ts onMessage, word for word: `unknown thread ${f.thread_id}`
  mac.send(mkFrame('error', { ref: f.id, code: 'bad_frame', message: 'unknown thread trip' }) as never)
  await until(
    () =>
      // a deleted thread's rows are gone from the device (#2247): there, only the line the owner can read says it
      deleted
        ? readable(p).some((x) => x.includes('did not take a message'))
        : Object.values(p.store.getState().messages)
            .flat()
            .some((m) => m.receipt === 'not_delivered'),
    8000,
    'the refusal reached the phone',
  )
  return { p, b }
}

it(
  'control: with the thread still there, the owner can read that the Mac did not take the message',
  async () => {
    const { p } = await run(false)
    expect(readable(p).join('\n')).toMatch(/did not take a message/)
  },
  t(60_000),
)

it(
  'the owner is told that a message for a thread deleted meanwhile was not taken',
  async () => {
    const { p, b } = await run(true)
    expect(p.outboxSize()).toBe(0) // no copy left to send again
    expect(p.store.getState().threads.map((t) => t.id)).not.toContain('trip')
    expect(readable(p).join('\n')).toMatch(/did not take a message|Take the 9:40/)
    // the words and the reason together, once, in the default thread: on the phone and in the browser
    await until(() => readable(b).some((x) => x.includes('Take the 9:40')), 8000, 'the other device has it')
    for (const c of [p, b]) {
      const told = readable(c).filter((x) => x.includes('did not take a message'))
      expect(told).toHaveLength(1)
      expect(told[0]).toMatch(/^general: .*Take the 9:40 and book two seats$/s)
    }
  },
  t(60_000),
)

// #2320: a network that refuses the WebSocket and lets HTTPS through, badly: every third answer is lost after the relay did the work.
it(
  'on a network that blocks WebSockets, messages and replies pass over HTTPS, once and in order',
  async () => {
    gate.up = false
    // the pauses between two tries are cut short
    const real = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) =>
      real(fn, ms !== undefined && ms >= 500 && ms <= 5000 ? ms / 20 : ms, ...a)) as typeof setTimeout)
    let asked = 0
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      if (path === '/api/me') return Response.json({ device_pinned: true })
      const headers = { ...(init.headers as Record<string, string>), ...r.appHeaders }
      const res = await realFetch(`${r.httpBase}${path}`, { ...init, headers })
      if (path !== '/api/link' && ++asked % 3 === 0) throw new TypeError('Failed to fetch')
      return res
    })
    const p = device(createMemoryStorage())
    mac.pin((await p.ensureDevice()) as never)
    await p.start({ pinned: true })
    const words = ['one', 'two', 'three', 'four']
    for (const text of words) await p.sendMessage({ threadId: 'general', text })
    await until(() => p.store.getState().connection === 'online', 30_000, 'online over HTTPS')
    for (const w of words) reply('general', `re ${w}`)
    const rows = () => (p.store.getState().messages.general ?? []).map((m) => m.text)
    await until(
      () => rows().filter((x) => x?.startsWith('re ')).length >= 4 && p.outboxSize() === 0,
      20_000,
      'all through',
    )
    const atMac = () => mac.notified.flatMap((f) => (f.type === 'message' ? [f.text] : []))
    await until(() => atMac().length >= words.length, 8000, 'the Mac has them')
    expect(atMac()).toEqual(words)
    expect(rows().filter((x) => x?.startsWith('re '))).toEqual(words.map((w) => `re ${w}`))
  },
  t(60_000),
)
