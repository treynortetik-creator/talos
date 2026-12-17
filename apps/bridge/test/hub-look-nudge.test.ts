// The hub's two halves of "a refused hello may heal": it asks the supervisor to look at the thread's pane (a `look` file, nothing
// else, at most one a minute, only for a hello with the right nonce), and the worker's client asks again, slower each time, with one
// log line per change, until the record is true. The proof itself (hub/server.ts checkWorkerProof) is not touched here: a hello with
// no recorded pane is refused exactly as before. Real hub bridge; the hello is the hub's own check, or a real client.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fakeClock, t } from '@talos-app/testkit'
import { HubClient } from '../src/hub/client.ts'
import { pgidOf } from '../src/hub/server.ts'
import { createLogger } from '../src/log.ts'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000))

const NONCE = '0123456789abcdef0123456789abcdef'
let h: Harness | undefined
let client: HubClient | undefined
afterEach(async () => {
  client?.close()
  client = undefined
  await h?.stop()
  h = undefined
})

async function hub(clock?: ReturnType<typeof fakeClock>): Promise<Harness> {
  h = await startHarness({
    ...(clock ? { clock } : {}),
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
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  return h
}

function record(hh: Harness, state: string, o: { pane?: number; stale?: boolean; now?: number } = {}) {
  const at = new Date((o.now ?? Date.now()) - (o.stale ? 60_000 : 0)).toISOString()
  writeFileSync(
    join(hh.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: at, workers_supported: true, reads_control: true },
      threads: {
        trip: {
          state,
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: o.pane ?? 0,
          cwd: hh.home,
          error: null,
        },
      },
    }),
  )
  mkdirSync(join(hh.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(hh.home, 'workers', 'trip', 'nonce'), NONCE)
}

const lookPath = (hh: Harness) => join(hh.home, 'workers', 'trip', 'look')
const hello = (hh: Harness, nonce = NONCE) =>
  hh.bridge.hub?.checkHello({ thread_id: 'trip', pid: process.pid, nonce }, process.pid) ?? null

describe('the hub nudges the supervisor after a refused hello', () => {
  for (const state of ['parked', 'failed']) {
    test(`${state} with no pane: the hello is refused as before, and a look file is written with nothing in it`, async () => {
      const hh = await hub()
      record(hh, state)
      expect(hello(hh)).toMatchObject({ code: 'not_owner', message: expect.stringContaining('no worker is recorded') })
      expect(existsSync(lookPath(hh))).toBe(true)
      expect(readFileSync(lookPath(hh), 'utf8').trim()).toBe('{"v":1}') // no pid, no thread name, no nonce, nothing to act on
    })
  }

  test('an off entry nudges nothing (the supervisor never repairs one)', async () => {
    const hh = await hub()
    record(hh, 'off')
    expect(hello(hh)).toMatchObject({ code: 'not_owner' })
    expect(existsSync(lookPath(hh))).toBe(false)
  })

  test('a parked entry that has a pane recorded nudges nothing (the refusal is about the group, not a missing pane)', async () => {
    const hh = await hub()
    record(hh, 'parked', { pane: (pgidOf(process.pid) as number) + 1 })
    expect(hello(hh)).toMatchObject({ code: 'not_owner', message: expect.stringContaining('pane group') })
    expect(existsSync(lookPath(hh))).toBe(false)
  })

  test('a wrong nonce nudges nothing', async () => {
    const hh = await hub()
    record(hh, 'parked')
    expect(hello(hh, 'f'.repeat(32))).toMatchObject({ code: 'not_owner' })
    expect(existsSync(lookPath(hh))).toBe(false)
  })

  test('a stale supervisor, or an entry that has a pane (a wrong process group), nudges nothing', async () => {
    const hh = await hub()
    record(hh, 'parked', { stale: true })
    expect(hello(hh)).not.toBeNull()
    expect(existsSync(lookPath(hh))).toBe(false)
    record(hh, 'live', { pane: (pgidOf(process.pid) as number) + 1 })
    expect(hello(hh)).toMatchObject({ code: 'not_owner', message: expect.stringContaining('pane group') })
    expect(existsSync(lookPath(hh))).toBe(false)
  })

  test('at most one a minute for a thread', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock)
    record(hh, 'parked', { now: clock.now() })
    hello(hh)
    expect(existsSync(lookPath(hh))).toBe(true)
    rmSync(lookPath(hh)) // the supervisor took it
    clock.advance(60_000 - 1000)
    record(hh, 'parked', { now: clock.now() })
    hello(hh)
    expect(existsSync(lookPath(hh))).toBe(false)
    clock.advance(2000)
    record(hh, 'parked', { now: clock.now() })
    hello(hh)
    expect(existsSync(lookPath(hh))).toBe(true)
  })

  test('the proof is not loosened: with a pane recorded and the right group the hello passes, with none it is refused', async () => {
    const hh = await hub()
    record(hh, 'parked')
    expect(hello(hh)).not.toBeNull()
    record(hh, 'live', { pane: pgidOf(process.pid) as number })
    expect(hello(hh)).toBeNull()
  })

  test('a transient look-file write failure allows the next hello to request repair', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock)
    record(hh, 'parked', { now: clock.now() })
    const path = lookPath(hh)
    mkdirSync(path)
    expect(hello(hh)).not.toBeNull()
    rmSync(path, { recursive: true })
    clock.advance(5_000)
    expect(hello(hh)).not.toBeNull()
    expect(existsSync(path)).toBe(true)
  })
})

describe('a refused worker asks again, slower, with one line per change', () => {
  const makeClient = (hh: Harness, lines: string[]) =>
    new HubClient({
      sockPath: hh.bridge.ctx.paths.hubSock,
      threadId: 'trip',
      nonce: NONCE,
      log: createLogger(null, 'info', (l) => lines.push(l)),
      reconnectMs: 30,
    })

  test('refused again and again for one cause: one log line; accepted once the record is true; then one line for that', async () => {
    const hh = await hub()
    record(hh, 'parked')
    const lines: string[] = []
    client = makeClient(hh, lines)
    expect(await client.connect()).toBe(false)
    await sleep(700) // timing-ok: several tries at a growing gap
    expect(lines.filter((l) => l.includes('refused')).length).toBe(1)
    record(hh, 'live', { pane: pgidOf(process.pid) as number }) // the supervisor made the record true
    await waitFor(() => client?.connected === true, 5000, 'the hello accepted on a retry')
    expect(lines.filter((l) => l.includes('accepted after refusals')).length).toBe(1)
  })

  test('a different cause is a new line; closing the client stops the asking', async () => {
    const hh = await hub()
    record(hh, 'parked')
    const lines: string[] = []
    client = makeClient(hh, lines)
    await client.connect()
    record(hh, 'parked', { stale: true }) // now the supervisor is "not running": another refusal
    await waitFor(() => lines.filter((l) => l.includes('refused')).length >= 2, 5000, 'a second line for the new cause')
    client.close()
    const before = lines.length
    await sleep(300) // timing-ok: negative window: nothing after close
    expect(lines.length).toBe(before)
  })
})

describe('a reply sent while a hello hangs', () => {
  test('a hub that accepts and never answers: one socket at a time, and out() gives up within two hello timeouts', async () => {
    const hh = await hub()
    const sockPath = join(hh.home, 'hung-hub.sock')
    let conns = 0
    const srv = createServer((s) => {
      conns++
      s.on('error', () => {})
    }) // accepts, never answers
    await new Promise<void>((r) => srv.listen(sockPath, () => r()))
    try {
      client = new HubClient({
        sockPath,
        threadId: 'trip',
        nonce: NONCE,
        log: createLogger(null, 'info', () => {}),
        reconnectMs: 30,
      })
      void client.connect() // a hello in flight
      await sleep(100) // timing-ok: the first socket is open
      const t0 = Date.now()
      const a = await client.out({ type: 'x', id: 'f1' })
      const took = Date.now() - t0
      expect(a.state === 'refused' || a.state === undefined).toBe(true)
      expect(took).toBeLessThan(t(11_000))
      // the in-flight try, then exactly one more: never a second socket beside a live one
      expect(conns).toBeLessThanOrEqual(2)
    } finally {
      srv.close()
    }
  })
})

test('a worker advertises schedules again after its legacy hub is replaced', async () => {
  const hh = await hub()
  record(hh, 'live', { pane: pgidOf(process.pid) as number })
  const legacy = join(hh.home, 'legacy.sock')
  const current = join(hh.home, 'current.sock')
  let disconnect = () => {}
  const old = createServer((s) => {
    s.on('data', (data) => {
      const msg = JSON.parse(String(data))
      if (msg.features) s.end(JSON.stringify({ t: 'refused', code: 'bad_frame', message: 'unknown field' }) + '\n')
      else {
        disconnect = () => s.destroy()
        s.write(JSON.stringify({ t: 'welcome', thread_id: 'trip' }) + '\n')
      }
    })
  })
  await new Promise<void>((resolve) => old.listen(legacy, resolve))
  try {
    client = new HubClient({
      sockPath: current,
      legacySockPath: legacy,
      nonce: NONCE,
      threadId: 'trip',
      reconnectMs: 30,
      log: createLogger(null, 'info', () => {}),
    })
    expect(await client.connect()).toBe(false)
    await waitFor(() => client?.connected === true)
    const { symlinkSync } = await import('node:fs')
    symlinkSync(hh.bridge.ctx.paths.hubSock, current)
    disconnect()
    await waitFor(() => client?.welcomeCount === 2)
    const ctx = hh.bridge.ctx
    const schedules = ctx.schedules
    try {
      Object.assign(ctx, { schedules: { sessionOnly: () => true } })
      const route = hh.bridge.router?.decide({
        content: 'Weekly report',
        meta: { kind: 'schedule_run', thread_id: 'trip', trust: 'owner', schedule_id: 'report' },
      })
      expect({ features: hh.bridge.hub?.featuresOf('trip'), to: route?.to }).toEqual({
        features: ['schedules/1'],
        to: 'worker',
      })
    } finally {
      Object.assign(ctx, { schedules })
    }
  } finally {
    client?.close()
    old.close()
  }
})
