// The Mac's bridge can be newer than the relay. A setting (or a value) this relay build does not know reaches devices live in
// `config.sync`; a device that reconnects must get the same config in `ready`, also after a relay restart.
import { FakeBridge, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'

vi.setConfig({ testTimeout: t(20_000) })
let r: RealRelay | null = null
let tr: TestRelay | null = null
afterEach(async () => {
  await r?.stop()
  await tr?.stop()
  r = null
  tr = null
})

type Obj = Record<string, unknown>
const base = structuredClone(DEFAULT_AGENT_CONFIG) as unknown as Obj

async function rig() {
  r = await startRealRelay()
  const rel = r
  const o = await rel.owner()
  const app = rel.app(o)
  await app.connect()
  const bridge = await new FakeBridge({
    relayWs: rel.wsBase,
    key: rel.bridgeKey,
    verifyOwner: false,
    consume: 'manual',
  }).connect()
  /** Sends the config; returns what a connected app got live and what a reconnecting one gets in `ready`. */
  const sync = async (config: Obj) => {
    const rev = config.rev as number
    bridge.send({ type: 'config.sync', config, rev })
    const live = (await app.expectFrame('config.sync', (x) => x.rev === rev)).config as unknown as Obj
    return { live, ...(await reconnect()) }
  }
  const reconnect = async () => {
    const again = rel.app(o)
    await again.connect()
    const f = again.rec.of('ready', 'in')[0] as unknown as Obj
    return { ready: f.agent_config as Obj, threads: f.threads as Obj[], raw: JSON.stringify(f) }
  }
  return { rel, sync }
}

describe('a config from a Mac newer than the relay, on reconnect', () => {
  it('a setting the relay does not know survives a reconnect (ready), as it does live (config.sync)', async () => {
    const { rel, sync } = await rig()
    const { live, ready } = await sync({ ...base, rev: 2, future_setting: { on: true } })
    expect(live.future_setting).toEqual({ on: true })
    expect(ready.rev).toBe(2)
    expect(ready.future_setting).toEqual({ on: true })
    // the relay's own copy stays this build's parse: nothing in the relay acts on what it cannot check
    expect(rel.runtime.hub.agentConfig()).not.toHaveProperty('future_setting')
  })

  it('so does one inside a section, one on a thread, and a newer value of a known setting', async () => {
    const { sync } = await rig()
    const threads = (base.threads as Obj[]).map((x) => ({ ...x, future_flag: `f-${x.id}` }))
    const {
      live,
      ready,
      threads: readyThreads,
    } = await sync({
      ...base,
      rev: 2,
      threads,
      agent: { ...(base.agent as Obj), future_name: 'x' },
      theme: 'a-newer-stock-theme',
    })
    for (const c of [live, ready]) {
      expect((c.agent as Obj).future_name).toBe('x')
      expect(c.theme).toBe('a-newer-stock-theme')
      expect((c.threads as Obj[]).map((x) => x.future_flag)).toEqual(threads.map((x) => x.future_flag))
    }
    expect(readyThreads.map((x) => x.future_flag)).toEqual(threads.map((x) => x.future_flag)) // the list the web app shows
  })

  it('a setting the Mac stops sending is gone from ready too', async () => {
    const { sync } = await rig()
    await sync({ ...base, rev: 2, future_setting: 1 })
    expect((await sync({ ...base, rev: 3 })).ready).not.toHaveProperty('future_setting')
  })

  it('an older Mac that leaves settings out: ready still carries their defaults', async () => {
    const { sync } = await rig()
    const { always_allow: _a, dev: _d, ...older } = base
    const { ready } = await sync({ ...older, dev: { thread_fence: false }, rev: 2 })
    expect(ready.always_allow).toEqual([])
    expect(ready.dev).toEqual({ thread_fence: false, note_lookup: true })
  })

  it('what the relay keeps from devices stays out of ready', async () => {
    const { sync } = await rig()
    const { ready, raw } = await sync({
      ...base,
      rev: 2,
      future_setting: 1,
      bug_webhook_url: 'https://hooks.example.com/services/secret-token-part',
      peers: [{ name: 'other', url: 'https://other.example.com/peer-token-part', future_field: 1 }],
    })
    expect(ready.future_setting).toBe(1)
    expect(ready.bug_webhook_host).toBe('hooks.example.com')
    expect(ready).not.toHaveProperty('peers')
    expect(raw).not.toMatch(/secret-token-part|peer-token-part/)
  })
})

describe('across a relay restart', () => {
  const readyConfig = async (relay: TestRelay) => {
    const app = await kit(relay).connectedApp()
    return app.rec.of('ready', 'in')[0]?.agent_config as unknown as Obj
  }
  const synced = async () => {
    tr = await startTestRelay()
    const bridge = await kit(tr).bridge({ verifyOwner: false, autoReply: false }).connect()
    const f = bridge.send({
      type: 'config.sync',
      config: { ...base, rev: 2, future_setting: { on: true } },
      rev: 2,
    } as never)
    await bridge.expectFrame('ack', (x) => x.ref === f.id, { direction: 'in' })
    await bridge.close()
    return tr
  }
  const restarted = async (relay: TestRelay) => {
    await relay.stopKeepData()
    return startTestRelay({ dir: relay.dir, bridgeKey: relay.bridgeKey })
  }

  it('the setting is still in ready', async () => {
    tr = await restarted(await synced())
    expect((await readyConfig(tr)).future_setting).toEqual({ on: true })
  })

  it('a config an older relay build saved since (it writes only its own copy) wins over the kept one', async () => {
    const relay = await synced()
    const store = relay.runtime.store
    const row = store.db.prepare("select value from core_state where key = 'config_sent'").get() as { value: Buffer }
    expect(row.value.toString('latin1')).not.toContain('future_setting') // sealed, like the config itself
    const cfg = store.getConfig()
    if (!cfg) throw new Error('no config')
    store.setConfig({ ...cfg, rev: 3, timezone: 'Europe/Paris' })
    store.db.prepare("insert or replace into core_state (key, value) values ('config_sent', ?)").run(row.value)
    tr = await restarted(relay)
    const ready = await readyConfig(tr)
    expect(ready.rev).toBe(3)
    expect(ready.timezone).toBe('Europe/Paris')
    expect(ready).not.toHaveProperty('future_setting')
  })
})
