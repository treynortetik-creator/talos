// owner-waiting.json: since when a message of the owner's own has waited unread, per thread, as the Mac reads it right before it says that one
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock, t } from '@talos-app/testkit'
import type { BridgeContext } from '../src/context.ts'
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
/** A route row as the hub stores it, without what else `route` does. */
const hold = (n: number, meta: Record<string, unknown>, over: { held_files?: boolean } = {}) =>
  router().store.addRoute({
    message_id: id(n),
    thread_id: 'trip',
    notification: note(n, meta),
    woke_at: clock.now(),
    deadline_at: clock.now() + 600_000,
    cold: false,
    ...over,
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

test('parked for the owner it still waits since it came; given to Main or dropped it does not', async () => {
  await hub()
  const sent = clock.now()
  await router().route(note(1))
  await router().route(note(2))
  clock.advance(5_000)
  for (const n of [1, 2]) {
    const row = router().store.route(id(n))
    if (row) router().offers.park(row, 'deadline')
  }
  await router().offers.offersIdle()
  expect(router().store.offer(id(1))).toBeDefined()
  expect(waiting()).toEqual({ trip: sent })
  await router().offers.take([id(1)])
  expect(router().store.claimedBy(id(1))).toBe('main')
  expect(waiting()).toEqual({ trip: sent }) // the second one, sent at the same time
  const offers = router().offers as unknown as { dropOne(id: string): void }
  offers.dropOne(id(2))
  expect(waiting()).toEqual({})
})

test("only the owner's own words count: no run, hand-off, timer, card tap, outside text or unknown kind", async () => {
  await hub()
  const others: Array<Record<string, unknown>> = [
    { kind: 'schedule_run' },
    { kind: 'handoff', trust: 'agent' },
    { kind: 'wake', trust: 'agent' },
    { kind: 'card_action' },
    { kind: 'text', trust: 'external' },
    { kind: 'text', trust: undefined },
    { kind: undefined },
    { kind: 'text ' },
  ]
  for (const [i, meta] of others.entries()) hold(i + 1, meta)
  router().syncLines()
  expect(waiting()).toEqual({})
  hold(9, { kind: 'file' })
  router().syncLines()
  expect(waiting()).toEqual({ trip: clock.now() })
})

test('a file that is damaged, forged, dated ahead or a link is replaced by what the claims say; the link is not followed', async () => {
  await hub()
  const ahead = clock.now() + 3_600_000
  for (const bad of [
    '',
    '{',
    '[]',
    '{"v":2,"at":1,"threads":{}}',
    JSON.stringify({ v: 1, at: ahead, threads: { trip: 1 } }),
  ]) {
    writeFileSync(path(), bad)
    look()
    expect(waiting()).toEqual({})
  }
  const target = join(h.home, 'not-ours.json')
  writeFileSync(target, 'keep')
  rmSync(path())
  symlinkSync(target, path())
  look()
  expect(lstatSync(path()).isSymbolicLink()).toBe(false)
  expect(readFileSync(target, 'utf8')).toBe('keep')
  await router().route(note(1))
  writeFileSync(path(), JSON.stringify({ v: 1, at: ahead, threads: waiting() }))
  look()
  expect(file().at).toBe(clock.now())
})

test('a file that cannot be written never stops a message or a read', async () => {
  await hub()
  rmSync(path(), { force: true })
  mkdirSync(path())
  await router().route(note(1))
  expect(readInbound(ctx(), 'trip').messages).toHaveLength(1)
})

/** A session whose status file cannot be worked out or written, one way each. `spoil` breaks the file itself, `over` what the session has. */
const BROKEN: Array<[string, { spoil?: () => void; over?: () => PropertyDescriptorMap }]> = [
  ['no folder is known', { over: () => ({ paths: { value: undefined } }) }],
  ['the folder is not a path', { over: () => ({ paths: { value: { home: undefined } } }) }],
  [
    'asking for the folder fails',
    {
      over: () => ({
        paths: {
          get() {
            throw new Error('no folder')
          },
        },
      }),
    },
  ],
  ['the folder is a file', { over: () => ({ paths: { value: { home: join(h.home, 'workers.json') } } }) }],
  ['the file is a folder', { spoil: () => mkdirSync(path()) }],
  ['the file is a pipe', { spoil: () => execFileSync('mkfifo', [path()]) }],
  ['the file is a link to nowhere', { spoil: () => symlinkSync(join(h.home, 'gone', 'x.json'), path()) }],
]
for (const [what, { spoil, over }] of BROKEN)
  test(`a claimed message always reaches its session: ${what}`, async () => {
    await hub()
    await router().route(note(1))
    await router().route(note(2))
    if (spoil) {
      rmSync(path(), { force: true })
      spoil()
    }
    const session = Object.create(ctx(), over?.() ?? {}) as BridgeContext
    expect(readInbound(session, 'trip').messages.map((m) => m.meta.message_id)).toEqual([id(1), id(2)])
    expect(router().store.claimedBy(id(1))).toBe('worker:trip')
    expect(router().store.claimedBy(id(2))).toBe('worker:trip')
    // and the hub's next look puts right what the session could not say
    if (what === 'the file is a folder') rmSync(path(), { recursive: true })
    look()
    expect(waiting()).toEqual({})
  })
