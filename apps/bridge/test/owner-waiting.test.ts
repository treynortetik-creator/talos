// owner-waiting.json: since when a message of the owner's own has waited unread, per thread, as the Mac reads it right before it says that one
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock, t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import type { ThreadRouter } from '../src/router/router.ts'
import { readInbound } from '../src/tools/read-inbound.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const id = (n: number) => `m_01JBF3V7Q8K2M4N6P8R0S2T4A${n}`
let h: Harness
let clock: ReturnType<typeof fakeClock>
afterEach(() => h?.stop())

function workers(over: Record<string, unknown> = {}) {
  const entry = {
    state: 'live',
    session_id: null,
    tmux: 't-trip',
    pane_pid: 0,
    cwd: '/home/alex/trip',
    restarts: [],
    error: null,
  }
  const supervisor = {
    pid: 1,
    heartbeat_at: new Date(clock.now()).toISOString(),
    workers_supported: true,
    reads_control: true,
    subthreads_supported: true,
  }
  writeFileSync(
    join(h.home, 'workers.json'),
    JSON.stringify({ v: 1, supervisor, threads: { trip: { ...entry, ...over } } }),
  )
}

/** A hub with a thread `trip` that has its own session. It does not look by itself: a test calls `look`. */
async function hub() {
  clock = fakeClock(new Date().toISOString())
  h = await startHarness({
    clock,
    bridge: { pollMs: 2_000_000_000 },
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
          session_opts: { cwd: '/home/alex/trip' },
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(h.home, 'run', 'hub.sock')))
  workers()
}
const router = () => h.bridge.router as ThreadRouter
const ctx = () => h.bridge.ctx
const look = () => router().tick(() => {})
const path = () => join(h.home, 'owner-waiting.json')
const file = () =>
  JSON.parse(readFileSync(path(), 'utf8')) as { v: number; at: number; threads: Record<string, number> }
const waiting = () => file().threads
const note = (n: number, meta: Record<string, unknown> = {}): Notification => ({
  content: 'Book it',
  meta: { message_id: id(n), thread_id: 'trip', chat_id: 'trip', kind: 'text', trust: 'owner', ...meta } as never,
})

test('a routed owner message is listed from when it came, and gone the moment its session has read it', async () => {
  await hub()
  const sent = clock.now()
  await router().route(note(1))
  expect(waiting()).toEqual({ trip: sent })
  clock.advance(7_000)
  await router().route(note(2))
  expect(waiting()).toEqual({ trip: sent }) // the oldest one
  expect(readInbound(ctx(), 'trip').messages).toHaveLength(2)
  expect(waiting()).toEqual({})
  look()
  expect(waiting()).toEqual({})
})

test('a future-dated file or a link is replaced by what the claims say; the link is not followed', async () => {
  await hub()
  const ahead = clock.now() + 3_600_000
  const target = join(h.home, 'not-ours.json')
  writeFileSync(target, 'keep')
  rmSync(path(), { force: true })
  symlinkSync(target, path())
  look()
  expect(lstatSync(path()).isSymbolicLink()).toBe(false)
  expect(readFileSync(target, 'utf8')).toBe('keep')
  await router().route(note(1))
  writeFileSync(path(), JSON.stringify({ v: 1, at: ahead, threads: waiting() }))
  look()
  expect(file().at).toBe(clock.now())
})

test('an unwritable status file cannot prevent a worker reading its messages', async () => {
  await hub()
  await router().route(note(1))
  await router().route(note(2))
  rmSync(path(), { force: true })
  mkdirSync(path())
  expect(readInbound(ctx(), 'trip').messages.map((m) => m.meta.message_id)).toEqual([id(1), id(2)])
  rmSync(path(), { recursive: true })
  look()
  expect(waiting()).toEqual({})
})
