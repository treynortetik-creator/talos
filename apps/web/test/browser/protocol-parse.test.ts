// The page and the protocol agree: every frame the fake Mac sends parses under the real schemas (parseFrame), every frame the page
// sends (open, input of every kind, close, ack) parses too, and what is out of range is made to fit or dropped before it is sent.
import { BrowserEvent, newUlid, parseFrame } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fitEvent } from '../../src/features/browser/clamp.ts'
import { BrowserSession } from '../../src/features/browser/session.ts'
import type { BrowserEv } from '../../src/features/browser/types.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { unknownOfFrame } from '../../src/lib/unknownFrames.ts'

const SIGNED = {
  device_id: 'd_rjxnk4xufxem5xago5zd',
  osig: 'sKoKpIZ73EuMjJda9bK8HVOoVnXZ6D66x4-Q0dnySWXaT5Rk39Y0wm8988DiYgTpFnXFlNAYcIywNFuQZhsoTw',
}
let client: FakeClient
let session: BrowserSession
let fromMac: unknown[]
beforeEach(() => {
  vi.useFakeTimers()
  client = createFakeClient({})
  fromMac = []
  for (const t of ['browser.frame', 'browser.tabs', 'browser.install', 'browser.closed'] as const)
    client.onFrame(t, (f) => void fromMac.push(f))
  session = new BrowserSession({ client, sink: { draw: () => Promise.resolve() }, onView: () => {} })
})
afterEach(() => {
  session.dispose()
  client.close()
  vi.useRealTimers()
})
const flush = () => vi.advanceTimersByTimeAsync(0)

describe('the fake Mac under the real schemas', () => {
  it('sends frames, tabs and a close that parse', async () => {
    await session.start(1000, 600)
    await flush()
    session.act({ type: 'tab', op: 'new' })
    session.act({ type: 'nav', url: 'https://example.org/a' })
    await flush()
    await flush()
    client.fakeBrowser.end('lag')
    expect(fromMac.length).toBeGreaterThanOrEqual(5)
    for (const f of fromMac) {
      const r = parseFrame(f, { direction: 'relay_to_app' })
      expect(r.ok, JSON.stringify(r)).toBe(true)
    }
  })
})

describe('an older page and a frame it does not know', () => {
  it('drops an unknown type harmlessly: the parse fails and socket-connection only notes it as unknown', () => {
    const f = {
      v: 1,
      id: newUlid(),
      ts: new Date().toISOString(),
      type: 'browser.a_type_from_a_newer_mac',
      view_id: 'x',
    }
    expect(parseFrame(f, { direction: 'relay_to_app' }).ok).toBe(false)
    expect(unknownOfFrame(f)).toMatchObject({ kind: 'frame:browser.a_type_from_a_newer_mac' })
  })
})

describe('the install frames under the real schemas', () => {
  it('the fake Mac sends install progress and an installable closed that parse; the page sends install:true in a signed open that parses', async () => {
    client.fakeBrowser.needInstall(202)
    await session.start(1000, 600)
    await flush()
    await session.start(1000, 600, true)
    await flush()
    client.fakeBrowser.installProgress(55)
    client.fakeBrowser.failInstall("Couldn't install the browser: x. Check your internet connection and try again.")
    const types = fromMac.map((f) => (f as { type: string }).type)
    expect(types).toContain('browser.install')
    for (const f of fromMac) expect(parseFrame(f, { direction: 'relay_to_app' }).ok, JSON.stringify(f)).toBe(true)
    const offer = fromMac.find((f) => (f as { installable_mb?: number }).installable_mb === 202) as { type: string }
    expect(offer.type).toBe('browser.install')
    // the close keeps its old shape: no frame of type browser.closed carries it
    for (const f of fromMac)
      if ((f as { type: string }).type === 'browser.closed') expect(f).not.toHaveProperty('installable_mb')
    const open = client.fakeBrowser.sent.filter((f) => f.type === 'browser.open').at(-1)
    expect(open).toMatchObject({ install: true })
    expect(
      parseFrame(
        { v: 1, id: newUlid(), ts: new Date().toISOString(), ...SIGNED, ...open },
        { direction: 'app_to_relay' },
      ).ok,
    ).toBe(true)
  })
})

describe('the page under the real schemas', () => {
  it('sends an open, inputs of every kind, a credit and a close that parse', async () => {
    await session.start(99999.4, 0.2) // out of range: the open asks for a size the protocol takes
    await flush()
    const evs: BrowserEv[] = [
      { type: 'click', x: 1, y: 2, button: 'left', count: 2 },
      { type: 'down', x: 1, y: 2, button: 'left' },
      { type: 'move', x: 3, y: 4 },
      { type: 'up', x: 3, y: 4, button: 'left' },
      { type: 'wheel', x: 5, y: 6, dx: 0, dy: 120 },
      { type: 'key', key: 'Enter', code: 'Enter', mods: ['ctrl', 'shift'], down: true },
      { type: 'text', s: 'hi' },
      { type: 'nav', url: 'https://example.org/' },
      { type: 'back' },
      { type: 'forward' },
      { type: 'reload' },
      { type: 'tab', op: 'new' },
      { type: 'tab', op: 'select', tab_id: 'tab_1' },
      { type: 'tab', op: 'close', tab_id: 'tab_2' },
    ]
    for (const ev of evs) {
      session.act(ev)
      await flush()
    }
    session.close()
    const sent = client.fakeBrowser.sent
    const inputs = sent.filter((f) => f.type === 'browser.input')
    // the close lets go of the Enter still held down: one key-up after the fourteen
    expect(inputs).toHaveLength(evs.length + 1)
    expect(inputs.at(-1)).toMatchObject({ ev: { type: 'key', key: 'Enter', code: 'Enter', down: false } })
    for (const f of sent) {
      const signed = f.type !== 'browser.ack'
      const frame = { v: 1, id: newUlid(), ts: new Date().toISOString(), ...(signed ? SIGNED : {}), ...f }
      const r = parseFrame(frame, { direction: 'app_to_relay' })
      expect(r.ok, `${f.type}: ${JSON.stringify(r)}`).toBe(true)
    }
  })
})

describe('what is out of range is made to fit', () => {
  it('clamps coordinates and wheel turns, and cuts key names, so the protocol takes every one', () => {
    const wild: BrowserEv[] = [
      { type: 'click', x: -5, y: 99999.7, button: 'right', count: 9 },
      { type: 'down', x: Number.NaN, y: 4096.4, button: 'left' },
      { type: 'wheel', x: 1.6, y: 2.4, dx: -1e9, dy: 1e9 },
      { type: 'key', key: 'x'.repeat(100), code: '', mods: [], down: false },
    ]
    for (const ev of wild) {
      const fit = fitEvent(ev)
      expect(fit && BrowserEvent.safeParse(fit).success, JSON.stringify(ev)).toBe(true)
    }
    expect(fitEvent(wild[0] as BrowserEv)).toMatchObject({ x: 0, y: 4096, count: 3 })
    expect(fitEvent(wild[2] as BrowserEv)).toMatchObject({ x: 2, y: 2, dx: -10000, dy: 10000 })
  })
  it('drops what cannot be made to fit: an empty key, a tab with no id, a bad id, an address the Mac refuses, a long text', () => {
    expect(fitEvent({ type: 'key', key: '', code: 'A', mods: [], down: true })).toBeNull()
    expect(fitEvent({ type: 'tab', op: 'select' })).toBeNull()
    expect(fitEvent({ type: 'tab', op: 'close', tab_id: 'a b' })).toBeNull()
    expect(fitEvent({ type: 'nav', url: 'javascript:alert(1)' })).toBeNull()
    expect(fitEvent({ type: 'nav', url: `https://example.com/${'a'.repeat(8200)}` })).toBeNull()
    expect(fitEvent({ type: 'text', s: 'x'.repeat(1025) })).toBeNull()
    expect(fitEvent({ type: 'text', s: '' })).toBeNull()
  })
  it('a new tab carries no tab id, even if one was given', () => {
    expect(fitEvent({ type: 'tab', op: 'new', tab_id: 'tab_1' })).toEqual({ type: 'tab', op: 'new' })
  })
})
