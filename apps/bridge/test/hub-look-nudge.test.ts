// The hub's two halves of "a refused hello may heal": it asks the supervisor to look at the thread's pane (a `look` file, nothing
// else, at most one a minute, only for a hello with the right nonce), and the worker's client asks again, slower each time, with one
// log line per change, until the record is true. The proof itself (hub/server.ts checkWorkerProof) is not touched here: a hello with
// no recorded pane is refused exactly as before. Real hub bridge; the hello is the hub's own check, or a real client.
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { type fakeClock, t } from '@talos-app/testkit'
import { HubClient } from '../src/hub/client.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { type Harness, startHarness, tempHome, waitFor } from './helpers.ts'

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

  test('a wrong nonce nudges nothing', async () => {
    const hh = await hub()
    record(hh, 'parked')
    expect(hello(hh, 'f'.repeat(32))).toMatchObject({ code: 'not_owner' })
    expect(existsSync(lookPath(hh))).toBe(false)
  })

  test('the proof is not loosened: with a pane recorded and the right group the hello passes, with none it is refused', async () => {
    const hh = await hub()
    record(hh, 'parked')
    expect(hello(hh)).not.toBeNull()
    record(hh, 'live', { pane: pgidOf(process.pid) as number })
    expect(hello(hh)).toBeNull()
  })
})

test('a hub that accepts and never answers: a reply gives up instead of waiting for ever', async () => {
  const sockPath = join(tempHome(), 'hung.sock')
  const srv = createServer((s) => void s.on('error', () => {}))
  await new Promise<void>((r) => srv.listen(sockPath, () => r()))
  const real = globalThis.setTimeout
  const fast = spyOn(globalThis, 'setTimeout')
  fast.mockImplementation(((f: () => void, ms = 0) => real(f, ms / 200)) as typeof setTimeout) // 5 s are 25 ms
  try {
    client = new HubClient({ sockPath, threadId: 'trip', nonce: NONCE, log: nullLogger })
    void client.connect() // a hello in flight
    const late = new Promise((r) => real(() => r('still waiting'), t(1_000)))
    expect(await Promise.race([client.out({ type: 'x', id: 'f1' }), late])).not.toBe('still waiting')
  } finally {
    fast.mockRestore()
    srv.close()
  }
})
