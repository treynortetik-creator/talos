// Option C, WP-OC1 (docs/OPTION-C.md): worker mode, the hub socket, read_inbound, routing, the governor and thread.session.control,
// on real bridges (live = hub, and a worker) over the FakeRelay and a workers.json as the supervisor writes it. No real claude.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DedicatedConfig, newUlid, WakeFile } from '@talos-app/protocol'
import { bridgeChildEnv, fakeClock, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { cardUpdateFrame } from '../src/frames-out.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'

const NONCE = 'test-nonce-0123456789abcdef'
let h: Harness | undefined
let worker: Bridge | undefined
afterEach(async () => {
  await worker?.stop()
  worker = undefined
  await h?.stop()
  h = undefined
})

const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

type Entry = { state: string; pane_pid?: number; error?: unknown; extra?: Record<string, unknown> }
function writeWorkers(home: string, now: number, threads: Record<string, Entry>, opts: { stale?: boolean } = {}) {
  const at = new Date(opts.stale ? now - 60_000 : now).toISOString()
  const t: Record<string, unknown> = {}
  for (const [id, e] of Object.entries(threads))
    t[id] = {
      state: e.state,
      session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
      tmux: `t-${id}`,
      pane_pid: e.pane_pid ?? 0,
      cwd: home,
      error: e.error ?? null,
      ...e.extra,
    }
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: at, workers_supported: true, reads_control: true },
      threads: t,
    }),
  )
}
function writeNonce(home: string, id: string) {
  mkdirSync(join(home, 'workers', id), { recursive: true })
  writeFileSync(join(home, 'workers', id, 'nonce'), NONCE)
}

const myPgid = () => pgidOf(process.pid) as number

/** waitFor that also nudges a fake clock, so timers on it (the inbound settle window) can fire. */
async function waitTicking(clock: ReturnType<typeof fakeClock>, cond: () => boolean, ms = 4000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for condition')
    clock.advance(50)
    await sleep(20)
  }
}

async function hub(opts: { clock?: ReturnType<typeof fakeClock> } = {}) {
  h = await startHarness({
    ...(opts.clock ? { clock: opts.clock } : {}),
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        thread('trip', 'Trip', { session: 'dedicated' }),
        thread('garden', 'Garden', { session: 'dedicated' }),
        thread('shared_one', 'Shared'),
      ],
      dedicated: { enabled: true, governor: { on: true } },
    })) as never,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  return h
}

/** The cards the bridge made to ask the owner "Have Main take it?" for a message nobody answered (instead of giving it to Main). */
const offerCards = (hh: Harness) =>
  hh.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'card.create')
    .map(
      (r) =>
        (r.frame as { card: { id: string; payload_hash: string; title: string; body?: string; payload?: unknown } })
          .card,
    )
    .filter((c) => typeof (c.payload as { thread_offer?: unknown } | undefined)?.thread_offer === 'object')
const gotOffer = (hh: Harness, clock?: ReturnType<typeof fakeClock>) =>
  clock
    ? waitTicking(clock, () => offerCards(hh).length > 0)
    : waitFor(() => offerCards(hh).length > 0, 4000, 'the offer card')
/** The owner's tap on the newest offer card: `primary` is "Have Main take it". */
async function tapOffer(hh: Harness, action: 'primary' | 'kill' = 'primary') {
  const c = offerCards(hh).at(-1)
  expect(c, 'an offer card to tap').toBeDefined()
  await hh.app.resolveCard(c as { id: string }, action, (c as { payload_hash: string }).payload_hash)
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

describe('OC1: worker mode is fail-closed', () => {
  test('worker env plus TALOS_APP_BRIDGE=1: non-zero exit, no bridge.pid, no relay socket', async () => {
    const home = mkdtempSync(join(tmpdir(), 'oc1-fail-'))
    const argv = ['bun', 'run', join(import.meta.dir, '..', 'src', 'server.ts')]
    const proc = Bun.spawn(argv, {
      env: bridgeChildEnv(argv, {
        TALOS_APP_HOME: home,
        TALOS_TEST_ROOT: home,
        TALOS_APP_BRIDGE: '1',
        TALOS_APP_WORKER_THREAD: 'trip',
        TALOS_APP_RELAY_URL: 'http://127.0.0.1:9',
      }).env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, said] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
    expect(code).toBe(2)
    expect(said).toContain('a thread session is never the live bridge')
    expect(existsSync(join(home, 'bridge.pid'))).toBe(false)
    expect(existsSync(join(home, 'run', 'hub.sock'))).toBe(false)
  })
})

describe('OC1: the hub socket', () => {
  test('hub refuses hello from a pid outside the pane group, a wrong nonce, or a shared thread', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() + 999_999 } })
    writeNonce(hh.home, 'trip')
    const hubServer = hh.bridge.hub
    expect(hubServer).toBeDefined()
    expect(hubServer?.checkHello({ thread_id: 'trip', pid: process.pid, nonce: NONCE }, process.pid)?.code).toBe(
      'not_owner',
    )
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    expect(hubServer?.checkHello({ thread_id: 'trip', pid: process.pid, nonce: NONCE }, process.pid)).toBeNull()
    expect(
      hubServer?.checkHello({ thread_id: 'trip', pid: process.pid, nonce: 'x'.repeat(20) }, process.pid)?.code,
    ).toBe('not_owner')
    expect(hubServer?.checkHello({ thread_id: 'shared_one', pid: process.pid, nonce: NONCE }, process.pid)?.code).toBe(
      'not_owner',
    )
    // a dead pid (no process group) is refused
    expect(hubServer?.checkHello({ thread_id: 'trip', pid: 2 ** 22 + 17, nonce: NONCE }, process.pid)?.code).toBe(
      'not_owner',
    )
    // the real path: the client gets `refused`, not `welcome`
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() + 999_999 } })
    const w = await startWorker(hh.home, hh.relay.httpUrl, false)
    expect(await w.startWorker()).toBe(false)
    expect(w.hubClient?.lastRefusal?.code).toBe('not_owner')
  })

  test('a worker frame for another thread is refused by the hub', async () => {
    const hh = await hub()
    const res = await hh.bridge.hub?.onOut('trip', {
      v: 1,
      type: 'status',
      id: '01JBF3V7Q8K2M4N6P8R0S2T4A1',
      ts: new Date().toISOString(),
      thread_id: 'garden',
      state: 'working',
      since: new Date().toISOString(),
    })
    expect(res).toMatchObject({ ok: false, code: 'not_owner' })
    expect((await hh.bridge.hub?.onOut('trip', { type: 'config.sync', id: 'x' }))?.ok).toBe(false)
  })

  test('a worker reply is a plain agent message: rows only the bridge mints are refused by the hub', async () => {
    const hh = await hub()
    const reply = (extra: Record<string, unknown>) => ({
      v: 1,
      type: 'reply',
      id: newUlid(),
      ts: new Date().toISOString(),
      message: {
        id: `m_${newUlid()}`,
        thread_id: 'trip',
        author: 'agent',
        kind: 'text',
        text: 'hello',
        format: 'plain',
        attachments: [],
        via: 'headless', // a thread session is never the live bridge
        created_at: new Date().toISOString(),
        ...extra,
      },
    })
    expect(await hh.bridge.hub?.onOut('trip', reply({}))).toMatchObject({ ok: true })
    for (const extra of [{ kind: 'card' }, { via: 'app' }, { handoff: { label: 'Talos', type: 'TASK' } }, { seq: 7 }])
      expect(await hh.bridge.hub?.onOut('trip', reply(extra))).toMatchObject({ ok: false })
    // publish_page's row: a text message carrying exactly { page_id, title, version }; never a link, never on a file row
    const page = { page_id: `pg_${newUlid()}`, title: 'Rota', version: 'a'.repeat(64) }
    expect(await hh.bridge.hub?.onOut('trip', reply({ page }))).toMatchObject({ ok: true })
    const r = await hh.bridge.hub?.onOut('trip', reply({ page: { ...page, owner_url: 'https://evil.example.com/' } }))
    // refused, or (a page the frame schema could not read) carried as absent, never through with a link
    if (r?.ok) expect(JSON.stringify(hh.relay.frames.at(-1)?.frame)).not.toContain('evil.example.com')
    else expect(r).toMatchObject({ ok: false })
    expect(await hh.bridge.hub?.onOut('trip', reply({ kind: 'file', page }))).toMatchObject({ ok: false })
  })
})

describe('OC1: routing and read_inbound', () => {
  test('owner text in a dedicated thread: wake file, no notification to main; read_inbound returns it once', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    writeNonce(hh.home, 'trip')
    const w = await startWorker(hh.home, hh.relay.httpUrl)
    const before = hh.notes.length
    const sent = await hh.app.sendMessage('trip', 'Find a hotel near the station')
    const wakePath = join(hh.home, 'workers', 'trip', 'wake')
    await waitFor(() => existsSync(wakePath))
    const wake = WakeFile.parse(JSON.parse(readFileSync(wakePath, 'utf8')))
    expect(wake.message_ids).toEqual([sent.client_msg_id as string])
    expect(JSON.stringify(wake)).not.toContain('hotel') // ids only, never content
    expect(existsSync(join(hh.home, 'workers', 'trip', 'control'))).toBe(false) // a pointer never writes a control
    expect(hh.notes.length).toBe(before)
    const r = JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')
    expect(r.messages).toHaveLength(1)
    const n = r.messages[0]
    expect(n.content).toBe('Find a hotel near the station')
    expect(n.meta).toMatchObject({ thread_id: 'trip', chat_id: 'trip', kind: 'text', trust: 'owner' })
    expect(n.meta.message_id).toBe(sent.client_msg_id)
    const again = JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')
    expect(again.messages).toHaveLength(0)
  })

  test('a card the worker raised: its card_action is routed back to the worker', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    writeNonce(hh.home, 'trip')
    const w = await startWorker(hh.home, hh.relay.httpUrl)
    const res = await w.callTool('card', {
      thread_id: 'trip',
      kind: 'decision',
      title: 'Book the hotel',
      primary_label: 'Book',
      kill_label: 'Kill it',
      risk: 'low',
      origin: 'chat',
      destination: [],
    })
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    const created = await hh.relay.expectFrame('card.create', (f) => f.card.thread_id === 'trip', {
      direction: 'from_bridge',
    })
    await hh.app.resolveCard(created.card, 'kill', created.card.payload_hash)
    await waitFor(() => existsSync(join(hh.home, 'workers', 'trip', 'wake')))
    const r = JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')
    expect(r.messages[0]?.meta).toMatchObject({ kind: 'card_action', card_id: created.card.id })
    expect(hh.notes.filter((n) => n.meta.kind === 'card_action')).toHaveLength(0)
  })

  // A card a thread session raised, the owner's tap on it held for that session, and main's channel closed. Returns what main was told once
  // the channel is open again, so a test can prove nothing is sent late.
  async function heldTap(action: 'primary' | 'kill' | 'revise', clock: ReturnType<typeof fakeClock>) {
    const hh = await hub({ clock })
    writeWorkers(hh.home, clock.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    writeNonce(hh.home, 'trip')
    const w = await startWorker(hh.home, hh.relay.httpUrl)
    const res = await w.callTool('card', {
      thread_id: 'trip',
      kind: 'decision',
      title: 'Book the hotel',
      primary_label: 'Book',
      kill_label: 'Kill it',
      risk: 'low',
      origin: 'chat',
      destination: [],
    })
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    const created = await hh.relay.expectFrame('card.create', (f) => f.card.thread_id === 'trip', {
      direction: 'from_bridge',
    })
    const sentToMain: unknown[] = []
    const channel = { open: false }
    hh.bridge.setEmit(async (n) => {
      if (!channel.open) throw new Error('channel closed')
      sentToMain.push(n)
    })
    await hh.app.resolveCard(
      created.card,
      action,
      created.card.payload_hash,
      action === 'revise' ? { note: 'Make it cheaper' } : {},
    )
    await waitTicking(clock, () => existsSync(join(hh.home, 'workers', 'trip', 'wake')))
    const id = created.card.id
    const notices = () =>
      hh.relay.frames
        .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'reply')
        .map((r) => (r.frame as { message: { author: string; text?: string } }).message)
        .filter((m) => m.author === 'system')
        .map((m) => m.text ?? '')
    const failedUpdates = () =>
      hh.relay.frames.filter(
        (r) =>
          r.direction === 'from_bridge' &&
          r.frame.type === 'card.update' &&
          (r.frame as { card_id: string; state: string }).card_id === id &&
          (r.frame as { state: string }).state === 'failed',
      )
    return { hh, id, sentToMain, channel, notices, failedUpdates }
  }

  for (const action of ['primary', 'kill'] as const)
    test(
      `a ${action} still held when the thread's own session is switched off, and main cannot be told: the owner hears it`,
      async () => {
        const clock = fakeClock(new Date().toISOString())
        const t = await heldTap(action, clock)
        t.hh.bridge.ctx.config.update((c) => ({ ...c, dedicated: DedicatedConfig.parse({ enabled: false }) }))
        t.hh.bridge.optionCTick()
        await gotOffer(t.hh) // a switched-off thread: the owner is offered Main (or Drop it) instead
        expect(t.sentToMain).toHaveLength(0)
        await tapOffer(t.hh) // Have Main take it, while main's channel is closed
        await waitTicking(clock, () => t.notices().length > 0 || t.failedUpdates().length > 0)
        if (action === 'primary') {
          const upd = await t.hh.relay.expectFrame('card.update', (f) => f.card_id === t.id && f.state === 'failed', {
            direction: 'from_bridge',
          })
          expect(upd.result).toMatchObject({ ok: false, ran: false })
        } else await waitFor(() => t.notices().some((x) => x.includes("Kill didn't reach")), 5000, 'the owner notice')
        expect(t.sentToMain).toHaveLength(0)
      },
      t(30_000),
    )
})

describe('OC1: after a thread session is switched off', () => {
  const off = (hh: Harness) =>
    hh.bridge.ctx.config.update((c) => ({ ...c, dedicated: DedicatedConfig.parse({ enabled: false }) }))

  test('the hub itself refuses an old worker frame, but a card it raised can still report its result', async () => {
    const hh = await hub()
    writeWorkers(hh.home, Date.now(), { trip: { state: 'live', pane_pid: myPgid() } })
    hh.bridge.router?.store.setCardRaiser('c_01JBF3V7Q8K2M4N6P8R0S2T401', 'trip', Date.now())
    off(hh)
    const at = new Date().toISOString()
    const status = { v: 1, type: 'status', id: newUlid(), ts: at, thread_id: 'trip', state: 'working', since: at }
    expect(await hh.bridge.hub?.onOut('trip', status)).toMatchObject({ ok: false, code: 'worker_unavailable' })
    const update = cardUpdateFrame(Date.now(), {
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T401',
      state: 'done',
      result: { ok: true, text: 'done', at },
    })
    expect(await hh.bridge.hub?.onOut('trip', update)).toMatchObject({ ok: true })
  })
})

describe('OC1: card ownership', () => {
  test('a card.create over the hub for a card the worker did not mint is refused, in its own thread too', async () => {
    const hh = await hub()
    const made = await hh.bridge.callTool('card', {
      thread_id: 'trip',
      kind: 'decision',
      title: 'Main raised this',
      primary_label: 'Go',
      kill_label: 'Kill it',
      risk: 'low',
      origin: 'chat',
      destination: [],
    })
    expect(made.isError, made.content[0]?.text).toBeFalsy()
    const created = await hh.relay.expectFrame('card.create', (f) => f.card.thread_id === 'trip', {
      direction: 'from_bridge',
    })
    expect(await hh.bridge.hub?.onOut('trip', created as never)).toMatchObject({ ok: false, code: 'not_owner' })
    expect(hh.bridge.router?.store.cardRaiser(created.card.id)).toBeUndefined()
    // first writer wins: a raiser row can't move
    expect(hh.bridge.router?.store.setCardRaiser(created.card.id, 'trip', Date.now())).toBe(true)
    expect(hh.bridge.router?.store.setCardRaiser(created.card.id, 'garden', Date.now())).toBe(false)
    expect(hh.bridge.router?.store.cardRaiser(created.card.id)).toBe('trip')
  })
})
