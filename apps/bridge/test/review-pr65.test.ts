import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { DedicatedConfig } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { cardCreateFrame, cardUpdateFrame } from '../src/frames-out.ts'
import { HubClient } from '../src/hub/client.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { eventually, HARNESS_START_MS, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

// the waits of one test (the harness start, the hub, a card, the owner's answer) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

const NONCE = 'test-nonce-0123456789abcdef'
let h: Harness | undefined
let worker: Bridge | undefined

let clients: HubClient[] = []
afterEach(async () => {
  for (const c of clients) c.close()
  clients = []
  await worker?.stop()
  worker = undefined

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

type Entry = { state: string; pane_pid?: number; restarts?: string[] }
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
      restarts: e.restarts ?? [],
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

async function hub() {
  h = await startHarness({ config: dedicatedConfig as never })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  writeWorkers(h.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
  writeNonce(h.home, 'trip')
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

describe('card routing is exact', () => {
  test(
    "a worker cannot take over main's card in another thread by re-using its id in a card.create",
    async () => {
      const hh = await hub()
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
    "a worker cannot card.update main's card in its own thread over the hub",
    async () => {
      const hh = await hub()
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
})
test(
  'after the master switch is turned off, read_inbound no longer hands out messages routed before',
  async () => {
    const hh = await hub()
    const w = await startWorker(hh.home, hh.relay.httpUrl)
    await hh.app.sendMessage('trip', 'Find a hotel')
    await waitFor(() => existsSync(join(hh.home, 'workers', 'trip', 'wake')))
    // the owner turns thread sessions off: main answers every thread from now on
    hh.bridge.ctx.config.update((c) => ({ ...c, dedicated: DedicatedConfig.parse({ enabled: false }) }))
    const r = json(await w.callTool('read_inbound', {}))
    expect(r.messages).toHaveLength(0)
    expect((await w.callTool('reply', { thread_id: 'trip', text: 'still here' })).isError).toBe(true)
  },
  HARNESS_START_MS + t(30_000),
)
test(
  'the hub sent a reply but the socket closed before the ack: the relay still gets it once',
  async () => {
    const hh = await hub()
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

test('the hub is private and closes unauthenticated requests', async () => {
  const { home } = await hub()
  const path = join(home, 'run', 'hub.sock')
  expect(statSync(path).mode & 0o777).toBe(0o600)
  const frame = { ...mkFrame('status'), thread_id: 'trip', state: 'working', since: new Date().toISOString() }
  const socket = createConnection(path)
  try {
    socket.write(`${JSON.stringify({ t: 'out', frame })}\n`)
    let reply = ''
    for await (const chunk of socket) reply += chunk
    expect(JSON.parse(reply)).toMatchObject({ t: 'refused', code: 'unauthorized' })
  } finally {
    socket.destroy()
  }
})
test('worker cannot set Main permission mode', async () => {
  const hh = await hub()
  const w = await startWorker(hh.home, hh.relay.httpUrl)
  const result = await w.callTool('permission_mode', { thread_id: 'trip', mode: 'ask' })
  expect(result.isError).toBe(true)
  expect(existsSync(join(hh.home, 'permission-mode-request.json'))).toBe(false)
})
test('a worker crash after reading a message leaves a notice in the thread', async () => {
  const hh = await hub()
  const w = await startWorker(hh.home, hh.relay.httpUrl)
  await hh.app.sendMessage('trip', 'Find a hotel')
  await waitFor(() => existsSync(join(hh.home, 'workers', 'trip', 'wake')))
  expect(json(await w.callTool('read_inbound', {})).messages).toHaveLength(1)
  await w.stop()
  worker = undefined
  writeWorkers(hh.home, Date.now(), { trip: { state: 'parked', restarts: [new Date().toISOString()] } })
  await eventually(() => {
    hh.bridge.optionCTick()
    expect(
      hh.relay.frames.some(
        (f) =>
          f.direction === 'from_bridge' &&
          f.frame.type === 'reply' &&
          f.frame.message.author === 'system' &&
          f.frame.message.thread_id === 'trip',
      ),
    ).toBe(true)
  })
})
