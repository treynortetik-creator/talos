// @vitest-environment node
import { THREAD_SESSIONS_FEATURE } from '@talos-app/protocol'
import { FakeBridge, FakeRelay, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'

let relay: FakeRelay
let client: SocketClient
let bridge: FakeBridge | undefined
beforeEach(async () => {
  relay = await new FakeRelay().start()
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
})
afterEach(async () => {
  client.close()
  await bridge?.close()
  bridge = undefined
  await relay.stop()
})

/** Sends a patch and returns how it ends, with the id of the patch frame the relay saw and the config it was based on. */
async function patch() {
  const seen = relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'config.patch').length
  const outcome = client.patchConfig({ timezone: 'Europe/Paris' }).then(
    () => 'saved',
    (e: { code?: string }) => `refused:${e.code}`,
  )
  await waitFor(
    () => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'config.patch').length > seen,
    2000,
    'patch',
  )
  const frames = relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'config.patch')
  const id = frames[frames.length - 1]?.raw.id as string
  const cfg = client.store.getState().config
  if (!cfg) throw new Error('no config')
  return { outcome, id, cfg }
}

const sync = (cfg: { rev: number }, extra: Record<string, unknown> = {}) =>
  relay.sendToApps(mkFrame('config.sync', { config: { ...cfg, rev: cfg.rev + 1 }, rev: cfg.rev + 1, ...extra }))
const refuse = (ref: string, code: string) => relay.sendToApps(mkFrame('error', { ref, code, message: 'refused' }))

/** One save the bridge answers by naming it: from then on this bridge is known to say so. */
async function bridgeAnswersByName() {
  const first = await patch()
  sync(first.cfg, { applied: first.id })
  expect(await first.outcome).toBe('saved')
}

it('a config.patch the bridge refuses with config_conflict is not reported as saved', async () => {
  await bridgeAnswersByName()
  const { outcome, id, cfg } = await patch()
  // a sync with no `applied` (an agent card applied, a poll, or the conflict path), then the bridge's refusal of this save
  sync(cfg)
  refuse(id, 'config_conflict')
  expect(await outcome).toBe('refused:config_conflict')
})

it('a refusal after several unrelated syncs still reaches the save', async () => {
  await bridgeAnswersByName()
  const { outcome, id, cfg } = await patch()
  sync(cfg)
  sync({ ...cfg, rev: cfg.rev + 1 })
  refuse(id, 'config_field_forbidden')
  expect(await outcome).toBe('refused:config_field_forbidden')
})

it('the save settles on its own applied sync, whatever syncs came before it', async () => {
  await bridgeAnswersByName()
  const { outcome, id, cfg } = await patch()
  sync(cfg)
  sync({ ...cfg, rev: cfg.rev + 1 }, { applied: id })
  expect(await outcome).toBe('saved')
})

/** What a presence frame says of the connected bridge. */
const presence = (features: string[], online = true) =>
  relay.sendToApps(
    mkFrame('presence', { bridge_online: online, last_seen: new Date().toISOString(), queue_depth: 0, features }),
  )
const lists = (feature: string) => () => client.store.getState().presence.features?.includes(feature) === true

it('the first save after opening the app is refused, not saved, when an agent card was applied first', async () => {
  // the app opens on a Mac that is already connected: only `ready` says what its bridge is
  client.close()
  bridge = new FakeBridge({
    relayWs: relay.wsBase,
    key: relay.bridgeKey,
    features: [THREAD_SESSIONS_FEATURE],
    verifyOwner: false, // the test answers the save itself
  })
  await bridge.connect()
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  expect(lists(THREAD_SESSIONS_FEATURE)()).toBe(true)
  const { outcome, id, cfg } = await patch()
  sync(cfg)
  refuse(id, 'config_conflict')
  expect(await outcome).toBe('refused:config_conflict')
  expect(client.store.getState().config?.timezone).not.toBe('Europe/Paris')
})

it('the first save after the bridge comes back is refused, not saved, when an agent card was applied first', async () => {
  presence([THREAD_SESSIONS_FEATURE], false)
  presence([THREAD_SESSIONS_FEATURE])
  await waitFor(lists(THREAD_SESSIONS_FEATURE), 2000, 'features')
  const { outcome, id, cfg } = await patch()
  sync(cfg)
  refuse(id, 'config_conflict')
  expect(await outcome).toBe('refused:config_conflict')
})
