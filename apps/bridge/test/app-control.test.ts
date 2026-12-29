// m5/app-control: the owner's agent runs the app through approval cards. Thread operations (create, rename, retopic, archive, the
// own-session switch) and the newly listed settings go through config_propose with old and new on the card; trust mode applies a
// LOW change directly and never a HIGH one; a mac row is refused either way; a thread session may propose for its own thread
// only; every applied change names how to revert it and emits a named event. Real bridge + FakeRelay + a signing FakeApp.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { eventually, type Harness, pushCardResolvePastRelay, startHarness, waitFor } from './helpers.ts'

// the waits of one test (the harness start, a card, the owner's answer) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
let worker: Bridge | undefined
afterEach(async () => {
  await worker?.stop()
  worker = undefined
  await h?.stop()
  h = undefined
})

const RELAY = { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] }
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const cfg = (x: Harness) => x.bridge.ctx.config.config
const cards = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create')
    .map((r) => r.raw.card as CardT)
const noCardMinted = (x: Harness) => expect(cards(x).filter((c) => c.kind === 'config')).toHaveLength(0)

const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'agent',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

// `lock` (default on): the card flow. Off, a change the owner asked for is made at once (settings-on-request.test.ts).
async function start(
  o: { trust?: boolean; dedicated?: boolean | 'unwritten'; threads?: unknown[]; lock?: boolean } = {},
) {
  h = await startHarness({
    relay: RELAY,

    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      ...(o.trust ? { trust_mode: true } : {}),
      ...(o.lock === false ? {} : { settings_lock: true }),
      ...(o.dedicated === 'unwritten'
        ? {}
        : { dedicated: o.dedicated === false ? { enabled: false, max_live: 2 } : { enabled: true } }),
      threads: [
        ...c.threads,
        thread('trip', 'Trip', { topic: 'Flights' }),
        thread('garden', 'Garden'),
        ...(o.threads ?? []),
      ],
    })) as never,
  })
  return h
}

async function ownerAsks(x: Harness, thr = 'general', msg = 'please change that') {
  await x.app.sendMessage(thr, msg)
  await waitFor(
    () =>
      x.bridge.ctx.store
        .ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 50)
        .some((m) => m.thread_id === thr && m.text === msg),
    4000,
    'owner row',
  )
}
const propose = (x: Harness, changes: unknown, extra: Record<string, unknown> = {}) =>
  x.bridge.callTool('config_propose', { thread_id: 'general', reason: 'you asked', changes, ...extra })
async function proposeCard(x: Harness, changes: unknown) {
  const r = await propose(x, changes)
  expect(r.isError, text(r)).toBeFalsy()
  const id = /card (c_\S+) pending/.exec(text(r))?.[1] as string
  expect(id, text(r)).toBeTruthy()
  await waitFor(() => cards(x).some((c) => c.id === id), 4000, 'card.create reached the relay')
  return cards(x).find((c) => c.id === id) as CardT
}
const approve = (x: Harness, card: CardT) => x.app.resolveCard(card, 'primary', card.payload_hash)

describe('the lock off: what the owner asked for is made at once, low or high; the lock on: a card; mac is always refused', () => {
  test.each([false, true])(
    'permission_relay is refused with trust mode %p: no card, nothing written',
    async (trust) => {
      await start({ trust, lock: false })
      const x = h as Harness
      await ownerAsks(x)
      const before = JSON.stringify(cfg(x))
      for (const path of ['permission_relay', 'trust_mode', 'bug_webhook_url', 'work.retention', 'work.enabled']) {
        const r = await propose(x, [{ path, value: false }])
        expect(r.isError, path).toBe(true)
        expect(text(r), path).toMatch(/can't be changed by you/)
      }
      noCardMinted(x)
      expect(JSON.stringify(cfg(x))).toBe(before)
    },
    t(95_000),
  )

  test(
    'a thread card forged against a mac row is refused again at apply, and nothing is written',
    async () => {
      await start({ trust: true })
      const x = h as Harness
      await ownerAsks(x)
      const good = await proposeCard(x, [{ path: 'threads.trip.archived', value: true }])
      const { Card, bindingFrom, payloadHash } = await import('@talos-app/protocol')
      const forged = Card.parse({
        ...good,
        id: 'c_01JBF3V7Q8K2M4N6P8R0S9T9T7',
        payload: {
          v: 1,
          base_rev: cfg(x).rev,
          reason: 'x',
          changes: [{ path: 'permission_relay', old: true, new: false }],
        },
      })
      forged.payload_hash = payloadHash(bindingFrom(forged))
      x.bridge.ctx.ledger.create(forged, 'bridge')
      const before = JSON.stringify(cfg(x))
      await pushCardResolvePastRelay(x, forged, forged.payload_hash)
      await eventually(() => expect(x.bridge.ctx.ledger.get(forged.id)?.state).toBe('failed'))
      expect(JSON.stringify(cfg(x))).toBe(before)
    },
    t(115_000),
  )
})

describe('create_thread and archive_thread are thin wrappers over the same card', () => {
  test(
    'a share in another thread after the owner spoke still cancels it (a card, not a direct create)',
    async () => {
      await start({ trust: true })
      const x = h as Harness
      await ownerAsks(x, 'garden')
      x.bridge.ctx.store.addMessage({
        id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4V6',
        thread_id: 'inbox',
        seq: 99,
        author: 'owner',
        kind: 'text',
        text: 'shared text',
        format: 'plain',
        attachments: [],
        via: 'share',
        created_at: new Date(Date.now() + 1000).toISOString(),
      } as never)
      const r = await x.bridge.callTool('create_thread', { name: 'Errands' })
      expect(text(r)).toMatch(/card c_\S+ pending/)
    },
    t(95_000),
  )
})

describe('archiving a thread that has sub-threads', () => {
  /** The Mac app's workers.json, saying it checks sub-thread folders, with a fresh heartbeat. */
  const macSupportsSubThreads = (x: Harness) =>
    writeFileSync(
      join(x.bridge.ctx.paths.home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: {
          pid: 1,
          heartbeat_at: new Date().toISOString(),
          workers_supported: true,
          subthreads_supported: true,
        },
        threads: {},
      }),
      { mode: 0o600 },
    )

  test(
    'a sub-thread the owner made stops the agent before any card is drawn',
    async () => {
      await start({ threads: [thread('beds', 'Beds', { kind: 'fixed', parent_id: 'garden' })] })
      const x = h as Harness
      macSupportsSubThreads(x)
      await ownerAsks(x)
      const r = await x.bridge.callTool('archive_thread', { thread_id: 'garden' })
      expect(r.isError).toBe(true)
      noCardMinted(x)
    },
    t(95_000),
  )

  test(
    'archive_thread puts the parent and its live sub-threads on one card, even in trust mode, and approval archives them all',
    async () => {
      await start({ trust: true, threads: [thread('seeds', 'Seeds', { parent_id: 'garden' })] })
      const x = h as Harness
      macSupportsSubThreads(x)
      await ownerAsks(x)
      const r = await x.bridge.callTool('archive_thread', { thread_id: 'garden' })
      expect(r.isError, text(r)).toBeFalsy()

      const card = cards(x).find((c) => c.kind === 'config') as CardT
      expect(card.body).toContain('garden')
      expect(card.body).toContain('seeds')
      await approve(x, card)
      await eventually(() =>
        expect(
          cfg(x)
            .threads.filter((t) => t.archived)
            .map((t) => t.id)
            .sort(),
        ).toEqual(['garden', 'seeds']),
      )
    },
    t(105_000),
  )
})

describe('a thread session proposes for its own thread only', () => {
  const NONCE = 'test-nonce-0123456789abcdef'
  async function hubWithWorker() {
    await start({ dedicated: true })
    const x = h as Harness
    // trip has its own session
    x.bridge.ctx.config.update((c) => ({
      ...c,
      threads: c.threads.map((t) => (t.id === 'trip' ? { ...t, session: 'dedicated' as const } : t)),
    }))
    await waitFor(() => existsSync(join(x.home, 'run', 'hub.sock')))
    writeFileSync(
      join(x.home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
        threads: {
          trip: {
            state: 'live',
            session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
            tmux: 't-trip',
            pane_pid: pgidOf(process.pid),
            cwd: x.home,
            error: null,
          },
        },
      }),
    )
    mkdirSync(join(x.home, 'workers', 'trip'), { recursive: true })
    writeFileSync(join(x.home, 'workers', 'trip', 'nonce'), NONCE)
    worker = await Bridge.create({
      env: loadEnv({
        TALOS_APP_HOME: x.home,
        TALOS_APP_RELAY_URL: x.relay.httpUrl,
        TALOS_APP_WORKER_THREAD: 'trip',
        TALOS_APP_WORKER_NONCE: NONCE,
      }),
      logger: nullLogger,
    })
    expect(await worker.startWorker(), JSON.stringify(worker.hubClient?.lastRefusal)).toBe(true)
    return { x, w: worker }
  }
  const asWorker = (w: Bridge, changes: unknown, extra: Record<string, unknown> = {}) =>
    w.callTool('config_propose', { thread_id: 'trip', reason: 'you asked', changes, ...extra })

  test(
    'another thread, a global setting and a new thread are refused, with no card',
    async () => {
      const { x, w } = await hubWithWorker()
      await ownerAsks(x, 'trip', 'call this thread Travel')
      for (const changes of [
        [{ path: 'threads.garden.name', value: 'Plants' }],
        [{ path: 'timezone', value: 'Europe/Paris' }],
        [{ path: 'threads.errands', value: { name: 'Errands' } }],
        [{ path: 'default_thread', value: 'trip' }],
      ]) {
        const r = await asWorker(w, changes)
        expect(r.isError, JSON.stringify(changes)).toBe(true)
        expect(text(r)).toMatch(/own thread|under it/)
      }
      // naming another thread as the place for the card is refused by the lock
      expect(
        (await asWorker(w, [{ path: 'threads.trip.name', value: 'Travel' }], { thread_id: 'garden' })).isError,
      ).toBe(true)
      noCardMinted(x)

      expect(cfg(x).threads.find((t) => t.id === 'garden')?.name).toBe('Garden')
    },
    t(95_000),
  )

  test(
    "a thread session's card keeps its scope through the ledger: the owner moves the sub-thread before approving, and apply refuses",
    async () => {
      const { x, w } = await hubWithWorker()
      // the Mac app checks sub-thread folders, so a sub-thread may exist
      const file = join(x.home, 'workers.json')
      const mac = JSON.parse(readFileSync(file, 'utf8'))
      mac.supervisor.subthreads_supported = true
      writeFileSync(file, JSON.stringify(mac))
      x.bridge.ctx.config.update((c) => ({
        ...c,
        threads: c.threads.map((t) => (t.id === 'garden' ? { ...t, parent_id: 'trip' } : t)),
      }))
      const r = await asWorker(w, [{ path: 'threads.garden.topic', value: 'Plants and soil' }])
      expect(r.isError, text(r)).toBeFalsy()
      const id = /card (c_\S+) pending/.exec(text(r))?.[1] as string
      await waitFor(() => cards(x).some((c) => c.id === id), 4000, 'card.create')
      const card = cards(x).find((c) => c.id === id) as CardT
      expect(card.payload).toMatchObject({ scope: 'trip' })
      // the owner takes the sub-thread out from under trip meanwhile
      x.bridge.ctx.config.update((c) => ({
        ...c,
        threads: c.threads.map((t) => (t.id === 'garden' ? { ...t, parent_id: undefined } : t)),
      }))
      await approve(x, card)
      const upd = await x.relay.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'failed', {
        direction: 'from_bridge',
      })
      expect(upd.result?.text).toMatch(/can only change its own thread.*Nothing was changed/)
      expect(cfg(x).threads.find((t) => t.id === 'garden')?.topic).not.toBe('Plants and soil')
    },
    t(105_000),
  )
})
