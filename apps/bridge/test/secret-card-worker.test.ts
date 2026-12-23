// The private card from a thread that has its own agent (#2464, review round): the worker's call goes over the hub to the main
// bridge, which asks as the thread the connection proved. Real bridges, as option-c-oc1.test.ts: one live (the hub), one in worker
// mode. Every value is made up.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type CardT,
  newUlid,
  SECRET_CARD_FEATURE,
  type SecretCardPayloadT,
  sealSecret,
  WIDE_FEATURES_FEATURE,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { runCall } from '../src/call-note.ts'
import { loadEnv } from '../src/config.ts'
import { RPC_TIMEOUT_BY_TOOL } from '../src/hub/client.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { agentFolder } from '../src/secrets/files.ts'
import { SECRET_TOOL_WAIT_MS } from '../src/secrets/service.ts'
import { eventually, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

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

const row = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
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

async function up(extra: Record<string, unknown>[] = []) {
  h = await startHarness({
    relay: { relayFeatures: ['schedules/1', SECRET_CARD_FEATURE] },
    appFeatures: [WIDE_FEATURES_FEATURE, SECRET_CARD_FEATURE],
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [...c.threads, row('trip', 'Trip', { session: 'dedicated' }), ...extra.map((e) => e)],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  writeFileSync(
    join(h.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true, reads_control: true },
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: pgidOf(process.pid),
          cwd: h.home,
          error: null,
        },
      },
    }),
  )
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
async function give(hh: Harness, card: CardT, payload: SecretCardPayloadT, value: string) {
  const sealed = await sealSecret({
    pub: payload.pub,
    cardId: card.id,
    name: payload.name,
    agent: payload.agent,
    value,
  })
  const f = await hh.app.sign({
    v: 1,
    type: 'secret.give',
    id: newUlid(),
    ts: new Date().toISOString(),
    request_id: newUlid(),
    card_id: card.id,
    name: payload.name,
    agent: payload.agent,
    pub: payload.pub,
    sealed,
  })
  hh.app.send(f)
  return hh.relay.expectFrame('secret.result', (r) => r.request_id === f.request_id, { direction: 'to_app' })
}
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''

describe('a thread with its own agent asks over the hub', () => {
  test(
    'the card is in the proven thread with its agent and folder, the owner saves, and the thread session gets the way to use it',
    async () => {
      const { hh, w } = await up()
      const answer = w.callTool('request_secret', ASK)
      const { card, payload } = await cardOf(hh)
      expect(card.thread_id).toBe('trip')
      expect(payload).toMatchObject({ name: NAME, agent: 'Trip', agent_key: 'trip' })
      expect(payload.path).toBe(join(hh.home, 'keys', 'trip', NAME))
      expect((await give(hh, card, payload, 'fake-trip-value')).state).toBe('saved')
      const said = text(await answer)
      expect(said).toBe(
        `saved as ${NAME}. Use it only like this: ${NAME}="$(cat '${payload.path}')" your-command. Never print it, never write it into another file.`,
      )
      expect(readFileSync(payload.path, 'utf8')).toBe('fake-trip-value')
    },
    TEST_MS,
  )

  test(
    'thread, agent and folder come from what the connection proved: a call that names another thread or folder changes nothing',
    async () => {
      const { hh, w } = await up()
      const hub = w.hubClient
      if (!hub) throw new Error('no hub')
      const sent = hub.rpc('request_secret', {
        thread_id: 'general',
        agent_key: 'main',
        agent: 'Main',
        name: 'Weather key',
        env_name: NAME,
        reason: 'x',
      })
      const { card, payload } = await cardOf(hh)
      expect(card.thread_id).toBe('trip')
      expect(payload).toMatchObject({ agent: 'Trip', agent_key: 'trip' })
      await hh.app.resolveCard(card, 'kill', card.payload_hash)
      expect((await sent).text).toBe('declined')
    },
    TEST_MS,
  )

  test(
    'an answer after the thread session stopped waiting reaches that session as a notice',
    async () => {
      const { hh, w } = await up()
      const svc = hh.bridge.ctx.secretCards
      if (!svc) throw new Error('no service')
      svc.waitMs = 200
      const answer = w.callTool('request_secret', ASK)
      const { card, payload } = await cardOf(hh)
      expect(text(await answer)).toContain('still waiting')
      expect((await give(hh, card, payload, 'fake-late-trip')).state).toBe('saved')
      let got = ''
      await eventually(async () => {
        const r = JSON.parse(text(await w.callTool('read_inbound', {})) || '{}') as {
          messages?: Array<{ content: string }>
        }
        got += (r.messages ?? []).map((m) => m.content).join('\n')
        expect(got).toContain('saved as')
      }, t(10_000))
      expect(got).toContain(`${NAME}="$(cat '${payload.path}')" your-command`)
      expect(got).not.toContain('fake-late-trip')
      expect(secretCards(hh)).toHaveLength(1)
    },
    TEST_MS,
  )

  test(
    'a thread session that stopped before the answer is no waiter: the save reaches the next session as one note, and there is still one card',
    async () => {
      const { hh, w } = await up()
      const dead = w.callTool('request_secret', ASK)
      const { card, payload } = await cardOf(hh)
      await w.stop() // the session restarts: its hub connection closes
      worker = undefined
      await dead.catch(() => undefined)
      await sleep(t(300)) // timing-ok: the hub sees the closed connection
      expect((await give(hh, card, payload, 'fake-after-restart')).state).toBe('saved')
      const w2 = await startWorker(hh)
      let got = ''
      await eventually(async () => {
        const r = JSON.parse(text(await w2.callTool('read_inbound', {})) || '{}') as {
          messages?: Array<{ content: string }>
        }
        got += (r.messages ?? []).map((m) => m.content).join('\n')
        expect(got).toContain('saved as')
      }, t(10_000))
      expect(got.match(/saved as/g)).toHaveLength(1)
      expect(secretCards(hh)).toHaveLength(1)
    },
    TEST_MS,
  )

  test(
    'R3-1: a Stop of a thread call with its hub still connected ends that wait: the save is one note, and there is one card',
    async () => {
      const { hh, w } = await up()
      const ac = new AbortController()
      const dead = runCall({ signal: ac.signal }, () => w.callTool('request_secret', ASK))
      const { card, payload } = await cardOf(hh)
      ac.abort()
      await dead.catch(() => undefined)
      await sleep(t(300)) // timing-ok: the stop goes over the hub and main drops the waiter
      expect((await give(hh, card, payload, 'fake-after-stop')).state).toBe('saved')
      let got = ''
      await eventually(async () => {
        const r = JSON.parse(text(await w.callTool('read_inbound', {})) || '{}') as {
          messages?: Array<{ content: string }>
        }
        got += (r.messages ?? []).map((m) => m.content).join('\n')
        expect(got).toContain('saved as')
      }, t(10_000))
      expect(got.match(/saved as/g)).toHaveLength(1)
      expect(secretCards(hh)).toHaveLength(1)
    },
    TEST_MS,
  )

  test(
    'R3-1: two calls for one name, the first is stopped: the second still gets the answer, and the card is the same one',
    async () => {
      const { hh, w } = await up()
      const ac = new AbortController()
      const first = runCall({ signal: ac.signal }, () => w.callTool('request_secret', ASK))
      const { card, payload } = await cardOf(hh)
      const second = w.callTool('request_secret', ASK)
      await sleep(t(300)) // timing-ok: the second call joins the open card
      ac.abort()
      await first.catch(() => undefined)
      await sleep(t(300)) // timing-ok: the stop reaches main
      expect((await give(hh, card, payload, 'fake-two-calls')).state).toBe('saved')
      expect(text(await second)).toContain('saved as')
      expect(secretCards(hh)).toHaveLength(1)
    },
    TEST_MS,
  )

  test(
    'R3-1: a late stop for a call that already finished changes nothing; a stop that came before its request posts no card, and the save of a stopped live call is one note',
    async () => {
      const { hh, w } = await up()
      const hub = w.hubClient
      if (!hub) throw new Error('no hub')
      const done = hub.rpc('request_secret', { ...ASK, name: 'Weather key', reason: 'x', call_id: 'done-1' })
      const one = await cardOf(hh)
      expect((await give(hh, one.card, one.payload, 'fake-first')).state).toBe('saved')
      expect((await done).text).toContain('saved as')
      expect((await hub.rpc('request_secret', { stop: true, call_id: 'done-1' })).ok).toBe(true) // late: changes nothing
      // a stop before its own request: that request posts no card at all (nothing is asked, so nothing can be lost)
      expect((await hub.rpc('request_secret', { stop: true, call_id: 'early-1' })).ok).toBe(true)
      const before = secretCards(hh).length
      const early = await hub.rpc('request_secret', { ...ASK, name: 'Weather key', reason: 'x', call_id: 'early-1' })
      expect(early.text).toBe('stopped waiting')
      await sleep(t(200)) // timing-ok: a card, if one were posted, would be sent by now
      expect(secretCards(hh)).toHaveLength(before)
      // a new call (another id) is a normal request, and a save reaches the session as one note when nobody waits
      const ac = new AbortController()
      const live = runCall({ signal: ac.signal }, () => w.callTool('request_secret', ASK))
      const card2 = (
        await hh.relay.expectFrame('card.create', (x) => x.card.kind === 'secret' && x.card.id !== one.card.id, {
          direction: 'to_app',
        })
      ).card as CardT
      ac.abort()
      await live.catch(() => undefined)
      await sleep(t(300)) // timing-ok: the stop reaches main
      expect((await give(hh, card2, card2.payload as SecretCardPayloadT, 'fake-second')).state).toBe('saved')
      let got = ''
      await eventually(async () => {
        const r = JSON.parse(text(await w.callTool('read_inbound', {})) || '{}') as {
          messages?: Array<{ content: string }>
        }
        got += (r.messages ?? []).map((m) => m.content).join('\n')
        expect(got).toContain('saved as')
      }, t(10_000))
      expect(got.match(/saved as/g)).toHaveLength(1)
    },
    TEST_MS,
  )

  test(
    'R3-1: a stop and then the connection closing (the stop could not be told apart from a lost one) still give exactly one note',
    async () => {
      const { hh, w } = await up()
      const ac = new AbortController()
      const dead = runCall({ signal: ac.signal }, () => w.callTool('request_secret', ASK))
      const { card, payload } = await cardOf(hh)
      ac.abort()
      await dead.catch(() => undefined)
      await w.stop()
      worker = undefined
      await sleep(t(300)) // timing-ok: main sees the stop and the closed connection
      expect((await give(hh, card, payload, 'fake-stop-then-close')).state).toBe('saved')
      const w2 = await startWorker(hh)
      let got = ''
      await eventually(async () => {
        const r = JSON.parse(text(await w2.callTool('read_inbound', {})) || '{}') as {
          messages?: Array<{ content: string }>
        }
        got += (r.messages ?? []).map((m) => m.content).join('\n')
        expect(got).toContain('saved as')
      }, t(10_000))
      expect(got.match(/saved as/g)).toHaveLength(1)
      expect(secretCards(hh)).toHaveLength(1)
    },
    TEST_MS,
  )

  test(
    'R3-1: a stop from thread A does nothing to the wait of thread B for the same name',
    async () => {
      const { hh, w: a } = await up([row('camp', 'Camp', { session: 'dedicated' })])
      const wf = JSON.parse(readFileSync(join(hh.home, 'workers.json'), 'utf8'))
      wf.threads.camp = { ...wf.threads.trip, tmux: 't-camp', session_id: '7a1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c42' }
      writeFileSync(join(hh.home, 'workers.json'), JSON.stringify(wf))
      mkdirSync(join(hh.home, 'workers', 'camp'), { recursive: true })
      writeFileSync(join(hh.home, 'workers', 'camp', 'nonce'), 'camp-nonce-0123456789abcdef')
      const b = await startWorker(hh, 'camp', 'camp-nonce-0123456789abcdef')
      try {
        const forB = b.callTool('request_secret', { ...ASK, thread_id: 'camp' })
        const cardB = await cardOf(hh)
        const ac = new AbortController()
        const forA = runCall({ signal: ac.signal }, () => a.callTool('request_secret', ASK))
        await hh.relay.expectFrame('card.create', (x) => x.card.kind === 'secret' && x.card.id !== cardB.card.id, {
          direction: 'to_app',
        })
        ac.abort()
        await forA.catch(() => undefined)
        await sleep(t(300)) // timing-ok: A's stop reaches main
        expect((await give(hh, cardB.card, cardB.payload, 'fake-for-b')).state).toBe('saved')
        expect(text(await forB)).toContain('saved as') // B was still waiting: the answer came to its call, not as a note
      } finally {
        await b.stop()
      }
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
      expect(text(r)).toContain('not available in the thread that takes jobs')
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

  test('the hub waits longer for this tool than the tool waits for the owner; a thread whose id is main gets its own folder, never the Main one', () => {
    expect(RPC_TIMEOUT_BY_TOOL.request_secret).toBeGreaterThan(SECRET_TOOL_WAIT_MS)
    expect(agentFolder('main')).not.toBe('main')
    expect(agentFolder('Main')).not.toBe('main')
    expect(agentFolder('trip')).toBe('trip')
  })
})
