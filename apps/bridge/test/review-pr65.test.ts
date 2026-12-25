// Adversarial review of PR #65 (Option C WP-OC1 + WP-OC2). Each test asserts the CORRECT behaviour. The ones marked
// FINDING fail on the PR head (e03d30a); the rest document what holds. Real bridges (one live = the hub, one in worker
// mode) over the FakeRelay, a fake Bot API, the real hub socket and a workers.json written the way the supervisor writes it.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { DedicatedConfig } from '@talos-app/protocol'
import { type fakeClock, mkFrame, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { cardCreateFrame, cardUpdateFrame } from '../src/frames-out.ts'
import { HubClient } from '../src/hub/client.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { HARNESS_START_MS, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

// the waits of one test (the harness start, the hub, a card, the owner's answer) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

const NONCE = 'test-nonce-0123456789abcdef'
let h: Harness | undefined
let worker: Bridge | undefined
let extra: Bridge | undefined
let clients: HubClient[] = []
afterEach(async () => {
  for (const c of clients) c.close()
  clients = []
  await worker?.stop()
  worker = undefined
  await extra?.stop().catch(() => {})
  extra = undefined
  await h?.stop()
  h = undefined
})

const thread = (id: string, name: string, x: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...x,
})

type Entry = { state: string; pane_pid?: number }
function writeWorkers(home: string, now: number, threads: Record<string, Entry>) {
  const t: Record<string, unknown> = {}
  for (const [id, e] of Object.entries(threads))
    t[id] = {
      state: e.state,
      session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
      tmux: `t-${id}`,
      pane_pid: e.pane_pid ?? 0,
      cwd: home,
      error: null,
    }
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date(now).toISOString(), workers_supported: true, reads_control: true },
      threads: t,
    }),
  )
}
function writeNonce(home: string, id: string) {
  mkdirSync(join(home, 'workers', id), { recursive: true })
  writeFileSync(join(home, 'workers', id, 'nonce'), NONCE)
}
const myPgid = () => pgidOf(process.pid) as number

const dedicatedConfig = (c: Record<string, unknown> & { threads: unknown[] }) => ({
  ...c,
  threads: [
    ...c.threads,
    thread('trip', 'Trip', { session: 'dedicated' }),
    thread('garden', 'Garden', { session: 'dedicated' }),
    thread('shared_one', 'Shared'),
  ],
  dedicated: { enabled: true, governor: { on: true } },
})

async function hub(opts: { clock?: ReturnType<typeof fakeClock>; home?: string; trust?: boolean } = {}) {
  h = await startHarness({
    ...(opts.clock ? { clock: opts.clock } : {}),
    ...(opts.home ? { home: opts.home } : {}),
    config: (opts.trust ? (c: never) => ({ ...dedicatedConfig(c), trust_mode: true }) : dedicatedConfig) as never,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  return h
}

async function startWorker(home: string, relayUrl: string, connect = true) {
  worker = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: home,
      TALOS_APP_RELAY_URL: relayUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
  })
  if (connect) {
    const ok = await worker.startWorker()
    expect(ok, `the worker was refused: ${JSON.stringify(worker.hubClient?.lastRefusal)}`).toBe(true)
  }
  return worker
}

/** The real worker-side hub client, used the way any process in the pane group with the nonce could use it. */
async function rawClient(home: string, threadId = 'trip') {
  const c = new HubClient({
    sockPath: join(home, 'run', 'hub.sock'),
    threadId,
    nonce: NONCE,
    log: nullLogger,
    reconnectMs: 60_000,
  })
  clients.push(c)
  return { c, ok: await c.connect() }
}

const CARD_ARGS = {
  kind: 'decision',
  title: 'Pay the invoice',
  primary_label: 'Pay',
  kill_label: 'Kill it',
  risk: 'low',
  origin: 'chat',
  destination: [],
}
/** Main (the live bridge) raises a card in `threadId`; returns the card as the relay saw it. */
async function mainCard(hh: Harness, threadId: string, args: Record<string, unknown> = {}) {
  const r = await hh.bridge.callTool('card', { thread_id: threadId, ...CARD_ARGS, ...args })
  expect(r.isError, r.content[0]?.text).toBeFalsy()
  const id = /card (c_[0-9A-Z]+)/.exec(r.content[0]?.text ?? '')?.[1] as string
  const f = await hh.relay.expectFrame('card.create', (x) => x.card.id === id, { direction: 'from_bridge' })
  return f.card
}

const json = (r: { content: Array<{ text?: string }> }) => JSON.parse(r.content[0]?.text ?? '{}')

// ---------------------------------------------------------------------------------------------------------------------
// 1. Card routing and card ownership
// ---------------------------------------------------------------------------------------------------------------------

describe('PR65 review: card routing is exact', () => {
  test(
    "FINDING: a worker cannot take over main's card in another thread by re-using its id in a card.create",
    async () => {
      const hh = await hub()
      writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
      writeNonce(hh.home, 'trip')
      const card = await mainCard(hh, 'general')
      const { c, ok } = await rawClient(hh.home)
      expect(ok).toBe(true)
      // the worker re-announces main's card id as a card in its own thread
      await c.out(cardCreateFrame(Date.now(), { ...card, thread_id: 'trip' }))
      // the owner approves main's card in `general`: main must hear it, never trip's worker
      await hh.app.resolveCard(card, 'kill', card.payload_hash)
      const heard = () => hh.notes.filter((n) => n.meta.kind === 'card_action' && n.meta.card_id === card.id)
      await waitFor(() => heard().length >= 1, t(4000), 'main to hear the card action') // the start of the window: exactly one
      await sleep(t(400)) // timing-ok: negative window: no wake for trip's worker and no second copy for main
      expect(existsSync(join(hh.home, 'workers', 'trip', 'wake'))).toBe(false)
      expect(heard()).toHaveLength(1)
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    "FINDING: a worker cannot card.update main's card in its own thread over the hub",
    async () => {
      const hh = await hub()
      writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
      writeNonce(hh.home, 'trip')
      const card = await mainCard(hh, 'trip')
      const { c, ok } = await rawClient(hh.home)
      expect(ok).toBe(true)
      const ack = await c.out(
        cardUpdateFrame(Date.now(), { card_id: card.id, state: 'superseded', reason: 'superseded' }),
      )
      expect(ack.state).toBe('refused')
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    "FINDING: a worker's card_result is refused for a card main raised in the worker's thread",
    async () => {
      const hh = await hub()
      writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
      writeNonce(hh.home, 'trip')
      const card = await mainCard(hh, 'trip')
      await hh.app.resolveCard(card, 'primary', card.payload_hash)
      await hh.waitNotes(1)
      expect(hh.notes[0]?.meta).toMatchObject({ kind: 'card_action', card_id: card.id }) // main got it, as it should
      const w = await startWorker(hh.home, hh.relay.httpUrl)
      const r = await w.callTool('card_result', { card_id: card.id, ok: true, text: 'paid' })
      expect(r.isError).toBe(true)
      expect(hh.bridge.ctx.ledger.get(card.id)?.state).toBe('resolved')
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    "FINDING: a worker's card `supersedes` cannot retire main's pending card in another thread",
    async () => {
      const hh = await hub()
      writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
      writeNonce(hh.home, 'trip')
      const card = await mainCard(hh, 'general')
      const w = await startWorker(hh.home, hh.relay.httpUrl)
      await w.callTool('card', { thread_id: 'trip', ...CARD_ARGS, title: 'Mine', supersedes: card.id })
      await sleep(t(200)) // timing-ok: negative window, from the hub's answer to the worker's call: main's card stays pending
      expect(hh.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
    },
    HARNESS_START_MS + t(30_000),
  )
})

// ---------------------------------------------------------------------------------------------------------------------
// 2. Routing safety: switch flips, claims, deadlines
// ---------------------------------------------------------------------------------------------------------------------

describe('PR65 review: routing and claims', () => {
  test(
    'FINDING: after the master switch is turned off, read_inbound no longer hands out messages routed before',
    async () => {
      const hh = await hub()
      writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
      writeNonce(hh.home, 'trip')
      const w = await startWorker(hh.home, hh.relay.httpUrl)
      await hh.app.sendMessage('trip', 'Find a hotel')
      await waitFor(() => existsSync(join(hh.home, 'workers', 'trip', 'wake')))
      // the owner turns thread sessions off: main answers every thread from now on
      hh.bridge.ctx.config.update((c) => ({ ...c, dedicated: DedicatedConfig.parse({ enabled: false }) }))
      const r = json(await w.callTool('read_inbound', {}))
      expect(r.messages).toHaveLength(0)
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    "FINDING: after the master switch is turned off, the hub refuses the old worker's replies",
    async () => {
      const hh = await hub()
      writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
      writeNonce(hh.home, 'trip')
      const w = await startWorker(hh.home, hh.relay.httpUrl)
      hh.bridge.ctx.config.update((c) => ({ ...c, dedicated: DedicatedConfig.parse({ enabled: false }) }))
      const r = await w.callTool('reply', { thread_id: 'trip', text: 'still here' })
      expect(r.isError).toBe(true)
    },
    HARNESS_START_MS + t(30_000),
  )
})

// ---------------------------------------------------------------------------------------------------------------------
// 3. Delivery: one reply per post
// ---------------------------------------------------------------------------------------------------------------------

describe('PR65 review: delivery', () => {
  test(
    'FINDING: the hub sent a reply but the socket closed before the ack: the relay still gets it once',
    async () => {
      const hh = await hub()
      writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
      writeNonce(hh.home, 'trip')
      const w = await startWorker(hh.home, hh.relay.httpUrl)
      // the live bridge is superseded (or restarts) right after it sent the frame: its hub socket closes before the ack
      const tr = hh.bridge.ctx.transport
      const orig = tr.sendDurable.bind(tr)
      tr.sendDurable = async (f) => {
        const r = await orig(f)
        void hh.bridge.hub?.close()
        return r
      }
      const r = await w.callTool('reply', { thread_id: 'trip', text: 'Booked the train.' })
      // the worker no longer re-posts over HTTP (R0754): it says the answer was lost, and does not say "not sent"
      expect(r.isError).toBe(true)
      expect(r.content[0]?.text).toContain('may or may not have gone')
      expect(r.content[0]?.text).not.toContain('was not sent')
      tr.sendDurable = orig
      const booked = () =>
        hh.relay.frames.filter(
          (x) =>
            x.direction === 'from_bridge' &&
            x.frame.type === 'reply' &&
            (x.frame as { message: { text?: string } }).message.text === 'Booked the train.',
        )
      await waitFor(() => booked().length >= 1, t(4000), 'the reply to reach the relay') // the start of the window: one id
      await sleep(t(300)) // timing-ok: negative window: the worker no longer re-posts after the lost ack, so no second id
      // the hub's send reached the relay once; nothing re-posts it
      expect(new Set(booked().map((x) => x.frame.id)).size).toBe(1)
    },
    HARNESS_START_MS + t(30_000),
  )
})

// ---------------------------------------------------------------------------------------------------------------------
// 4. The hub socket
// ---------------------------------------------------------------------------------------------------------------------

/** Opens hub.sock, writes lines, collects what comes back until the hub closes it (or `ms` passes). */
async function rawLines(
  home: string,
  lines: string[],
  ms = 800,
  release?: Promise<void>,
): Promise<{ got: string[]; closed: boolean }> {
  return new Promise((resolve) => {
    const got: string[] = []
    let buf = ''
    let closed = false
    const s = createConnection(join(home, 'run', 'hub.sock'))
    s.setEncoding('utf8')
    s.on('connect', () => {
      for (const l of lines) s.write(l)
    })
    s.on('data', (d: string) => {
      buf += d
      let i = buf.indexOf('\n')
      while (i >= 0) {
        got.push(buf.slice(0, i))
        buf = buf.slice(i + 1)
        i = buf.indexOf('\n')
      }
    })
    s.on('error', () => {})
    s.on('close', () => {
      closed = true
    })
    const finish = () => {
      s.destroy()
      resolve({ got, closed })
    }
    setTimeout(finish, ms)
    void release?.then(finish)
  })
}

describe('PR65 review: hub socket', () => {
  test(
    'FINDING: a second connection for a thread that already has a welcomed worker is not welcomed too',
    async () => {
      const hh = await hub()
      writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
      writeNonce(hh.home, 'trip')
      const a = await rawClient(hh.home)
      expect(a.ok).toBe(true)
      await rawClient(hh.home)
      await sleep(t(150)) // timing-ok: negative window, from the second connect settling: still one welcomed connection
      expect(hh.bridge.hub?.connectedThreads().filter((t) => t === 'trip').length).toBe(1)
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'holds: the socket file is 0600; an out before hello is refused and closed',
    async () => {
      const hh = await hub()
      const { statSync } = await import('node:fs')
      expect(statSync(join(hh.home, 'run', 'hub.sock')).mode & 0o777).toBe(0o600)
      const frame = { ...mkFrame('status'), thread_id: 'trip', state: 'working', since: new Date().toISOString() }
      const r = await rawLines(hh.home, [`${JSON.stringify({ t: 'out', frame })}\n`])
      expect(r.got.map((l) => JSON.parse(l))).toEqual([expect.objectContaining({ t: 'refused', code: 'unauthorized' })])
      expect(r.closed).toBe(true)
    },
    HARNESS_START_MS + t(30_000),
  )
})

// ---------------------------------------------------------------------------------------------------------------------
// 5. Governor
// ---------------------------------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------------------------------
// 6. thread.session.control
// ---------------------------------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------------------------------
// 7. Compatibility
// ---------------------------------------------------------------------------------------------------------------------
