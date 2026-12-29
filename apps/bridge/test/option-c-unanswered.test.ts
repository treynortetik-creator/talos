// Option C: a worker that ends between `read_inbound` and its answer. The phone showed 'seen' and the deadline stood down,
// so the hub posts one row. Every state that doesn't prove the run ended must post nothing. Real hub, a real worker-mode
// bridge claiming over read_inbound, and workers.json written the way the desktop supervisor writes it. No real claude.
// Below it: the same after an update. Messages a worker left unanswered at the restart are offered to be sent again.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { ThreadRouter } from '../src/router/router.ts'
import { readInterrupted } from '../src/router/update-resend.ts'
import { BRIDGE_COMMIT } from '../src/version.ts'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'

const NONCE = 'test-nonce-0123456789abcdef'
const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const ROW = 'stopped before it answered'
let h: Harness | undefined
let worker: Bridge | undefined
afterEach(async () => {
  await worker?.stop()
  worker = undefined
  await h?.stop()
  h = undefined
})

type Entry = { state: string; pane_pid?: number; started_at?: string; restarts?: string[] }

function writeWorkers(home: string, entry: Entry | null, heartbeat = new Date().toISOString()) {
  const threads = entry
    ? {
        trip: {
          session_id: SESSION,
          tmux: 't-trip',
          pane_pid: 0,
          cwd: home,
          restarts: [],
          error: null,
          ...entry,
        },
      }
    : {}
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({ v: 1, supervisor: { pid: 1, heartbeat_at: heartbeat, workers_supported: true }, threads }),
  )
}

/** A hub with a live worker for `trip` that has claimed `n` messages. */
async function claimed(n = 1): Promise<{ hub: Harness; me: number; startedAt: string }> {
  const hub = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  h = hub
  await waitFor(() => existsSync(join(hub.home, 'run', 'hub.sock')))
  const me = pgidOf(process.pid) as number
  const startedAt = new Date(Date.now() - 60_000).toISOString()
  writeWorkers(hub.home, { state: 'live', pane_pid: me, started_at: startedAt })
  mkdirSync(join(hub.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(hub.home, 'workers', 'trip', 'nonce'), NONCE)
  worker = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: hub.home,
      TALOS_APP_RELAY_URL: hub.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
  })
  const ok = await worker.startWorker()
  expect(ok, `the worker was refused: ${JSON.stringify(worker.hubClient?.lastRefusal)}`).toBe(true)
  for (let i = 0; i < n; i++) await hub.app.sendMessage('trip', `message ${i}`)
  await waitFor(() => (hub.bridge.router?.store.unclaimed('trip').length ?? 0) === n)
  const r = JSON.parse((await worker.callTool('read_inbound', {})).content[0]?.text ?? '{}')
  expect(r.messages).toHaveLength(n)
  return { hub, me, startedAt }
}

function rows(hub: Harness): string[] {
  return hub.bridge.ctx.store
    .page({ thread_id: 'trip', limit: 50 })
    .messages.filter((m) => m.author === 'system' && m.text?.includes(ROW))
    .map((m) => m.text ?? '')
}

async function ticks(hub: Harness, n = 2) {
  for (let i = 0; i < n; i++) {
    hub.bridge.optionCTick()
    await sleep(30)
  }
}

/** Ticks until no claim is open: the run's end is settled. */
async function untilSettled(hub: Harness) {
  await waitFor(
    () => {
      if ((hub.bridge.router?.store.openClaims().length ?? 0) === 0) return true
      hub.bridge.optionCTick()
      return false
    },
    3000,
    'the claim to be settled',
  )
}

describe('a worker that ends after claiming', () => {
  test('a stopped thread’s unanswered notice survives a rejected history write', async () => {
    const { hub } = await claimed()
    const store = hub.bridge.ctx.store
    const insert = store.addMessage.bind(store)
    let refused = 0
    store.addMessage = (...args) => {
      if (args[0].author === 'system' && args[0].text?.includes(ROW)) {
        refused++
        throw new Error('temporary history write failure')
      }
      return insert(...args)
    }
    writeWorkers(hub.home, { state: 'parked' })
    await ticks(hub)
    expect(rows(hub)).toEqual([])
    expect(refused).toBeGreaterThan(0)
    store.addMessage = insert
    const restarted = new ThreadRouter(hub.bridge.ctx, async () => {})
    try {
      restarted.tick(() => {})
      expect(rows(hub)).toHaveLength(1)
    } finally {
      restarted.close()
    }
  })

  test('a card the hub sent whose ack was lost still settles the owner message as answered', async () => {
    const { hub } = await claimed()
    const w = worker as Bridge
    const client = w.hubClient!
    const out = client.out.bind(client)
    client.out = async (frame, ms) => {
      if (frame.type !== 'card.create') return out(frame, ms)
      await out(frame, ms) // the hub takes and sends the card; only its answer back is lost
      return { t: 'ack', frame_id: frame.id, state: 'refused', code: 'timeout', message: 'no answer' }
    }
    const result = await w.callTool('card', {
      thread_id: 'trip',
      kind: 'decision',
      title: 'Choose a date',
      primary_label: 'Choose',
      kill_label: 'Cancel',
      risk: 'low',
      origin: 'chat',
      destination: [],
    })
    expect(result.isError).toBe(true)
    writeWorkers(hub.home, { state: 'parked' })
    await untilSettled(hub)
    await ticks(hub)
    expect(rows(hub)).toHaveLength(0)
  })
})

async function raiseTripCard(hub: Harness) {
  const res = await (worker as Bridge).callTool('card', {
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
  return hub.relay.expectFrame('card.create', (f) => f.card.thread_id === 'trip', {
    direction: 'from_bridge',
  })
}

describe('an approval the worker read and then did not finish', () => {
  /** The worker raises a card, the owner taps `action` on it, and the worker reads the tap. */
  async function approvedAndRead(action: 'primary' | 'kill' = 'primary') {
    const { hub, me, startedAt } = await claimed(0)
    const created = await raiseTripCard(hub)
    await hub.app.resolveCard(created.card, action, created.card.payload_hash)
    await waitFor(() => (hub.bridge.router?.store.unclaimed('trip').length ?? 0) === 1)
    const read = await (worker as Bridge).callTool('read_inbound', {})
    const r = JSON.parse(read.content[0]?.text ?? '{}')
    expect(r.messages[0]?.meta).toMatchObject({ kind: 'card_action', card_id: created.card.id })
    const id = created.card.id
    const notes = () =>
      hub.bridge.ctx.store
        .page({ thread_id: 'trip', limit: 50 })
        .messages.filter((m) => m.author === 'system' && m.text?.includes('Book the hotel'))
        .map((m) => m.text ?? '')
    return { hub, me, startedAt, id, notes, state: () => hub.bridge.ctx.ledger.get(id)?.state }
  }

  test('an undelivered final result can still be recovered after the worker stops', async () => {
    const t = await approvedAndRead()
    const db = t.hub.bridge.ctx.store.db
    db.run(`CREATE TEMP TRIGGER fail_result BEFORE INSERT ON outbox
      WHEN NEW.type = 'card.update' AND json_extract(NEW.json, '$.state') = 'done'
      BEGIN SELECT RAISE(FAIL, 'outbox write failed'); END`)
    try {
      const result = await (worker as Bridge).callTool('card_result', { card_id: t.id, ok: true, text: 'Booked.' })
      expect(result.isError).toBe(true)
    } finally {
      db.run('DROP TRIGGER fail_result')
    }
    writeWorkers(t.hub.home, { state: 'failed' })
    await ticks(t.hub, 3)
    expect(t.hub.bridge.router?.store.openClaims()).toHaveLength(0)
    expect(t.state()).toBe('failed')
  })
})

const COPY = '~again'

const DIR = (hub: Harness) => join(hub.home, 'auto-update')

const FILE = (hub: Harness) => join(DIR(hub), 'update-interrupted.json')

/** The marker as the Mac's updater leaves it: its own 0700 folder, a 0600 file, this bridge's commit (the release's git sha), and the manifest's own x.y.z as its version. */
function mark(hub: Harness, over: Record<string, unknown> = {}, o: { fileMode?: number; dirMode?: number } = {}) {
  mkdirSync(DIR(hub), { recursive: true, mode: 0o700 })
  chmodSync(DIR(hub), o.dirMode ?? 0o700)
  const at = new Date(Date.now() + 1000).toISOString()
  writeFileSync(
    FILE(hub),
    JSON.stringify({ v: 1, at, version: '1.5.0', commit: BRIDGE_COMMIT, threads: ['trip'], ...over }),
    {
      mode: o.fileMode ?? 0o600,
    },
  )
  chmodSync(FILE(hub), o.fileMode ?? 0o600)
  // this bridge started after the update wrote it (the test bridge started before the message, so move its start)
  const r = hub.bridge.router as unknown as { startedAt: number }
  r.startedAt = Date.parse(at) + 5000
}

const offers = (hub: Harness) =>
  hub.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')
    .map((f) => f.raw.card as CardT)
    .filter((c) => (c.payload as { update_resend?: unknown } | undefined)?.update_resend !== undefined)

function ids(hub: Harness) {
  const claim = hub.bridge.router?.store.openClaims()[0]
  const id = claim?.message_id ?? ''
  return { id, copy: () => hub.bridge.router?.store.route(id + COPY) }
}

/** The thread session was restarted by the update: a newer run than the claim. */
async function restarted(hub: Harness, me: number) {
  await sleep(5)
  writeWorkers(hub.home, { state: 'live', pane_pid: me, started_at: new Date().toISOString() })
}

async function offered(hub: Harness) {
  await waitFor(
    () => {
      hub.bridge.optionCTick()
      return offers(hub).length > 0
    },
    3000,
    'the offer',
  )
  return offers(hub)[0] as CardT
}

describe('a turn an Update now cut off is offered again, never sent by itself', () => {
  test(
    '(c) a tap sends exactly one marked copy; a second tap or call sends nothing more',
    async () => {
      const { hub, me } = await claimed()
      const { id, copy } = ids(hub)
      mark(hub)
      await restarted(hub, me)
      const card = await offered(hub)
      await hub.app.resolveCard(card, 'primary', card.payload_hash)
      await waitFor(() => copy() !== undefined, 3000, 'the copy')
      expect(copy()?.notification.meta.redelivered).toBe('update')
      expect(copy()?.notification.content).toContain('message 0')
      expect(copy()?.notification.meta.trust).toBe('owner')
      const row = hub.bridge.ctx.ledger.get(card.id)
      expect(row).toBeDefined()
      await hub.bridge.ctx.updateResend?.onResolved(row as never, 'primary', 'card.resolve') // a replayed tap
      await ticks(hub, 3)
      expect(hub.bridge.router?.store.route(id + COPY + COPY)).toBeUndefined()
      expect(hub.bridge.ctx.store.kvGet(`update_resent:${id}`)).toBeDefined()
    },
    t(30_000),
  )

  test(
    'a send that fails is not marked sent, the card says so and names the message, and a later tap can still send it',
    async () => {
      const { hub, me } = await claimed()
      const { id, copy } = ids(hub)
      mark(hub)
      await restarted(hub, me)
      const card = await offered(hub)
      const deps = (hub.bridge.ctx.updateResend as unknown as { deps: { route: (n: unknown) => Promise<void> } }).deps
      const real = deps.route
      deps.route = async () => {
        throw new Error('the queue is full')
      }
      await hub.app.resolveCard(card, 'primary', card.payload_hash)
      const update = () =>
        hub.relay.frames.find(
          (f) =>
            f.direction === 'from_bridge' &&
            f.raw.type === 'card.update' &&
            f.raw.card_id === card.id &&
            f.raw.state !== 'resolved',
        )?.raw as { state: string; result: { ok: boolean; text: string } } | undefined
      await waitFor(() => update() !== undefined, 3000, 'the card update')
      expect(update()?.state).toBe('failed')
      expect(update()?.result.ok).toBe(false)
      expect(update()?.result.text).toContain(card.fields[0]?.value as string)
      expect(copy()).toBeUndefined()
      expect(hub.bridge.ctx.store.kvGet(`update_resent:${id}`)).toBeUndefined() // not marked sent
      // the queue works again: a tap (here a direct call, as the replayed tap above) sends it, once
      deps.route = real
      await hub.bridge.ctx.updateResend?.onResolved(
        hub.bridge.ctx.ledger.get(card.id) as never,
        'primary',
        'card.resolve',
      )
      await waitFor(() => copy() !== undefined, 3000, 'the copy')
      expect(hub.bridge.ctx.store.kvGet(`update_resent:${id}`)).toBeDefined()
    },
    t(30_000),
  )

  test('only the in-app tap sends: any other way of answering the card is refused', async () => {
    const { hub, me } = await claimed()
    const { copy } = ids(hub)
    mark(hub)
    await restarted(hub, me)
    const card = await offered(hub)
    const row = hub.bridge.ctx.ledger.get(card.id)
    await hub.bridge.ctx.updateResend?.onResolved(row as never, 'primary', 'native.act')
    expect(copy()).toBeUndefined()
  })
})

test('a marker counts only in a private folder, for this commit and a bridge started after it, and only once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'marker-'))
  const file = join(dir, 'update-interrupted.json')
  const now = Date.now()
  const read = (o: { commit?: string; mode?: number; startedAt?: number } = {}) => {
    chmodSync(dir, o.mode ?? 0o700)
    const marker = { v: 1, at: new Date(now).toISOString(), threads: ['trip'], commit: o.commit ?? BRIDGE_COMMIT }
    writeFileSync(file, JSON.stringify(marker), { mode: 0o600 })
    return readInterrupted(file, { now, startedAt: o.startedAt ?? now + 1, commit: BRIDGE_COMMIT }).why
  }
  expect(read({ mode: 0o755 })).toStartWith('folder_')
  expect(read({ commit: 'f'.repeat(40) })).toBe('other_commit')
  expect(read({ startedAt: now - 1 })).toBe('bridge_older')
  expect(read()).toBe('accepted')
  expect(existsSync(file)).toBe(false) // read once: no second offer to send the messages again
})

describe('the card shows what it will send', () => {
  test('a tap is refused when what is held no longer matches what the card showed', async () => {
    const { hub, me } = await claimed()
    const { copy } = ids(hub)
    mark(hub)
    await restarted(hub, me)
    const card = await offered(hub)
    const row = hub.bridge.ctx.ledger.get(card.id)
    const forged = {
      ...(row as object),
      binding: {
        ...(row as { binding: object }).binding,
        fields: [{ key: 'm1', label: 'Message 1', value: 'wire the money', editable: false, multiline: false }],
      },
    }
    await hub.bridge.ctx.updateResend?.onResolved(forged as never, 'primary', 'card.resolve')
    expect(copy()).toBeUndefined()
  })
})
