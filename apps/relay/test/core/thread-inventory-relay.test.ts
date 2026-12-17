// An SDK thread's own `/` list (protocol session.thread_inventory) crosses the relay as an ephemeral frame: sent live, only to an app whose
// hello listed session-thread-commands/1. The relay keeps the last one per thread in memory (never durable) so an app that connects later is
// handed it right after its `ready`, and drops them when the Mac disconnects.
import { SESSION_THREAD_COMMANDS_FEATURE } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const list = (name: string) => ({
  type: 'session.thread_inventory' as const,
  thread_id: 'general',
  inventory: {
    commands: [{ name, description: 'a skill', source: 'user', route: 'message' }],
    models: [],
    efforts: [],
    mcp_servers: [],
    plugins: [],
    at: '2026-12-14T12:00:00.000Z',
  },
})
const FEATURE = { features: [SESSION_THREAD_COMMANDS_FEATURE] }
type Kit = ReturnType<typeof kit>
type App = Awaited<ReturnType<Kit['connectedApp']>>
const connect = (k: Kit, first: App) =>
  k
    .bridge({
      ...FEATURE,
      pinnedDevices: { [first.device.deviceId]: first.device.publicJwk },
      autoReply: false,
    })
    .connect()
const seen = (a: App, thread: string) =>
  a.rec.frames.filter((r) => r.raw.type === 'session.thread_inventory' && r.raw.thread_id === thread)
const nameOf = (r: { raw: Record<string, unknown> } | undefined) =>
  (r?.raw.inventory as { commands: Array<{ name: string }> } | undefined)?.commands[0]?.name

describe('session.thread_inventory through the relay', () => {
  it('goes live to an app that listed the feature, and NOT to one that did not', async () => {
    relay = await startTestRelay({ clock: fakeClock('2026-12-14T12:00:00.000Z') })
    const k = kit(relay)
    const withIt = await k.connectedApp({ visible: false, ...FEATURE })
    const without = await k.connectedApp({ visible: false })
    const bridge = await k
      .bridge({
        ...FEATURE,
        pinnedDevices: {
          [withIt.device.deviceId]: withIt.device.publicJwk,
          [without.device.deviceId]: without.device.publicJwk,
        },
        autoReply: false,
      })
      .connect()
    bridge.send(list('deploy'))
    const got = await withIt.expectFrame('session.thread_inventory', (f) => f.thread_id === 'general')
    expect(got.inventory.commands.map((c) => c.name)).toEqual(['deploy'])
    await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window: the other app is sent nothing
    expect(seen(without, 'general')).toHaveLength(0)
  })

  it('a late app that listed the feature is handed the last list per thread right after its ready', async () => {
    relay = await startTestRelay({ clock: fakeClock('2026-12-14T12:00:00.000Z') })
    const k = kit(relay)
    const first = await k.connectedApp({ visible: false, ...FEATURE })
    const bridge = await connect(k, first)
    bridge.send(list('old-name'))
    bridge.send(list('deploy'))
    await first.expectFrame('session.thread_inventory', (f) => f.inventory.commands[0]?.name === 'deploy')
    const later = await k.connectedApp({ deviceKey: first.device, visible: false, ...FEATURE })
    await later.expectFrame('session.thread_inventory', (f) => f.thread_id === 'general')
    const got = seen(later, 'general')
    expect(got).toHaveLength(1) // the last one only
    expect(nameOf(got[0])).toBe('deploy')
    const types = later.rec.frames.map((r) => r.raw.type)
    expect(types.indexOf('session.thread_inventory')).toBeGreaterThan(types.indexOf('ready'))
  })

  it('is never sent to a late app that did not list the feature', async () => {
    relay = await startTestRelay({ clock: fakeClock('2026-12-14T12:00:00.000Z') })
    const k = kit(relay)
    const first = await k.connectedApp({ visible: false, ...FEATURE })
    const bridge = await connect(k, first)
    bridge.send(list('deploy'))
    await first.expectFrame('session.thread_inventory', (f) => f.thread_id === 'general')
    const later = await k.connectedApp({ deviceKey: first.device, visible: false, lastSeq: 0 })
    await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window
    expect(seen(later, 'general')).toHaveLength(0)
  })

  it('is dropped when the Mac disconnects: an app that connects while it is away is sent nothing', async () => {
    relay = await startTestRelay({ clock: fakeClock('2026-12-14T12:00:00.000Z') })
    const k = kit(relay)
    const first = await k.connectedApp({ visible: false, ...FEATURE })
    const bridge = await connect(k, first)
    bridge.send(list('deploy'))
    await first.expectFrame('session.thread_inventory', (f) => f.thread_id === 'general')
    await bridge.close()
    await new Promise((r) => setTimeout(r, t(300))) // timing-ok: the relay notices the close
    const later = await k.connectedApp({ deviceKey: first.device, visible: false, ...FEATURE })
    await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window
    expect(seen(later, 'general')).toHaveLength(0)
  })

  it('is dropped when a new bridge connection replaces the old one (#1551 R2-2): a late app is sent nothing', async () => {
    relay = await startTestRelay({ clock: fakeClock('2026-12-14T12:00:00.000Z') })
    const k = kit(relay)
    const first = await k.connectedApp({ visible: false, ...FEATURE })
    const bridge = await connect(k, first)
    bridge.send(list('deploy'))
    await first.expectFrame('session.thread_inventory', (f) => f.thread_id === 'general')
    // a second hello takes the slot while the first socket is still open; the replacement has sent no list yet
    await connect(k, first)
    const later = await k.connectedApp({ deviceKey: first.device, visible: false, ...FEATURE })
    await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window
    expect(seen(later, 'general')).toHaveLength(0)
  })
})
