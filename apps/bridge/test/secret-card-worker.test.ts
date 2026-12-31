// The private card from a thread that has its own agent (#2464): the main bridge asks as the thread the connection proved. Every value is made up.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, SECRET_CARD_FEATURE, type SecretCardPayloadT, WIDE_FEATURES_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { agentFolder } from '../src/secrets/files.ts'
import { outsideTextAt } from '../src/trust.ts'
import { WorkerStore } from '../src/worker/store.ts'
import { withTrip, writeTrip } from './dedicated-trip.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

const TEST_MS = t(60_000)
const NONCE = 'test-nonce-0123456789abcdef'
const NAME = 'WEATHER_API_KEY'
const ASK = { thread_id: 'trip', name: 'Weather key', env_name: NAME, reason: 'for the trip plan' }
let h: Harness | undefined
let worker: Bridge | undefined
afterEach(async () => {
  await worker?.stop()
  worker = undefined
  await h?.stop()
  h = undefined
})

async function startWorker(hh: Harness, thread = 'trip', nonce = NONCE) {
  const b = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: hh.home,
      TALOS_APP_RELAY_URL: hh.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: thread,
      TALOS_APP_WORKER_NONCE: nonce,
    }),
    logger: nullLogger,
  })
  expect(await b.startWorker()).toBe(true)
  if (thread === 'trip') worker = b
  return b
}

async function up() {
  h = await startHarness({
    relay: { relayFeatures: ['schedules/1', SECRET_CARD_FEATURE] },
    appFeatures: [WIDE_FEATURES_FEATURE, SECRET_CARD_FEATURE],
    config: withTrip,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  writeTrip(h.home, { pane_pid: pgidOf(process.pid) }, Date.now(), true)
  mkdirSync(join(h.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(h.home, 'workers', 'trip', 'nonce'), NONCE)
  const w = await startWorker(h)
  return { hh: h, w }
}

const secretCards = (hh: Harness) =>
  hh.relay.frames
    .filter((f) => f.direction === 'to_app' && (f.raw as { card?: { kind?: string } }).card?.kind === 'secret')
    .map((f) => (f.raw as { card: CardT }).card)

async function cardOf(hh: Harness) {
  const f = await hh.relay.expectFrame('card.create', (x) => x.card.kind === 'secret', { direction: 'to_app' })
  return { card: f.card as CardT, payload: f.card.payload as SecretCardPayloadT }
}

test('a thread called main gets a key folder of its own, never the one of Main', () => {
  expect(agentFolder('Main')).toStartWith('main-')
  expect(agentFolder('trip')).toBe('trip')
})

describe('a thread with its own agent asks over the hub', () => {
  test(
    'thread, agent and folder come from what the connection proved: a call that names another thread or folder changes nothing, and a late answer is a note there',
    async () => {
      const { hh, w } = await up()
      const hub = w.hubClient
      if (!hub) throw new Error('no hub')
      if (hh.bridge.ctx.secretCards) hh.bridge.ctx.secretCards.waitMs = 1 // the owner needs longer than the call waits
      const sent = hub.rpc('request_secret', { ...ASK, thread_id: 'general', agent_key: 'main', agent: 'Main' })
      const { card, payload } = await cardOf(hh)
      expect(card.thread_id).toBe('trip')
      expect(payload).toMatchObject({ agent: 'Trip', agent_key: 'trip' })
      expect((await sent).text).toStartWith('still waiting')
      await hh.app.resolveCard(card, 'kill', card.payload_hash)
      const waits = () => new WorkerStore(hh.bridge.ctx.store.db).waiting('trip')
      await waitFor(() => waits().length === 1)
      expect(waits()[0]?.notification.content).toContain(`${NAME} ended after you stopped waiting: declined`)
      expect(outsideTextAt(hh.bridge.ctx, 'trip')).toBeUndefined() // Talos's own note: what the owner asked before still counts
    },
    TEST_MS,
  )

  test(
    'the fleet lead thread and a thread that lost its own session are refused over the hub',
    async () => {
      const { hh, w } = await up()
      const cfg = hh.bridge.ctx.config.config
      const trip = cfg.threads.find((x) => x.id === 'trip') as unknown as Record<string, unknown> | undefined
      if (!trip) throw new Error('no trip')
      trip.session_opts = { ...((trip.session_opts as object | undefined) ?? {}), fleet_lead: true }
      const r = await w.callTool('request_secret', ASK)
      expect(r.isError).toBe(true)
      trip.session_opts = { model: 'x', idle_park_min: 5 }
      trip.session = 'shared'
      const again = await w.callTool('request_secret', ASK)
      expect(again.isError).toBe(true)
      expect(secretCards(hh)).toHaveLength(0)
    },
    TEST_MS,
  )

  test(
    'a scheduled or headless run with no owner still cannot ask',
    async () => {
      const { hh } = await up()
      const hl = await Bridge.create({
        env: loadEnv({ TALOS_APP_HOME: hh.home, TALOS_APP_RELAY_URL: hh.relay.httpUrl }),
        logger: nullLogger,
        headless: true,
      })
      try {
        const r = await hl.callTool('request_secret', { ...ASK, thread_id: 'general' })
        expect(r.isError).toBe(true)
      } finally {
        await hl.stop()
      }
      expect(secretCards(hh)).toHaveLength(0)
    },
    TEST_MS,
  )
})
