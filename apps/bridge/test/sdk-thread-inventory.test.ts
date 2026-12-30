// An SDK thread's own `/` list on its way to the app (session/sdk-thread-inventory.ts), only with the feature session-thread-commands/1.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as P from '@talos-app/protocol'
import { inventoryFromSdkCommands } from '../src/sdk-thread/command-inventory.ts'
import { writeThreadInventory } from '../src/sdk-thread/command-share.ts'
import { SessionControls } from '../src/session/controls.ts'
import { takeWake } from '../src/worker-lifecycle/index.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})
const T0 = Date.parse('2026-12-14T12:00:00.000Z')
const THREADS = [
  { id: 'general', name: 'general', kind: 'chat' },
  { id: 'work', name: 'work', kind: 'chat', session: 'dedicated', runtime: 'sdk' },
  { id: 'other', name: 'other', kind: 'chat', session: 'dedicated', runtime: 'sdk' },
  { id: 'pane', name: 'pane', kind: 'chat', session: 'dedicated' },
]
const CONFIG = { threads: THREADS, default_thread: 'general', dedicated: { enabled: true } }

function world() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-threadinv-')))
  homes.push(home)
  writeFileSync(join(home, 'config.json'), JSON.stringify(CONFIG))
  // the runner's file: the session each SDK thread holds now (a list is served only while its stamp is that session)
  const held = { work: { session_id: 'sess-work-1' }, other: { session_id: 'sess-other-1' } }
  writeFileSync(join(home, 'sdk-workers.json'), JSON.stringify({ threads: held }))
  let now = T0
  const sent: Record<string, unknown>[] = []
  const ctx = {
    mode: 'live',
    env: {},
    paths: { home },
    clock: { now: () => now, setTimeout: () => 0, clearTimeout() {} },
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    config: {
      config: { ...CONFIG, session_models: ['default'] },
      thread: (id: string) => THREADS.find((t) => t.id === id),
    },
    store: { kvGet: () => undefined, kvSet() {}, kvDelete() {}, addMessage: () => undefined },
    transport: {
      sendEphemeral: (f: Record<string, unknown>) => sent.push(f) > 0,
      sendDurable: async (f: Record<string, unknown>) => void sent.push(f),
    },
    mod: {
      liveState: () => undefined,
      liveInventory: () => undefined,
      snapshot: () => ({ live: false }),
      enqueue: () => true,
    },
  } as never
  const controls = new SessionControls(ctx)
  const list = (names: string[], thread: 'work' | 'other' = 'work') =>
    writeThreadInventory(
      home,
      thread,
      inventoryFromSdkCommands(
        names.map((name) => ({ name, description: `the ${name} skill` })),
        new Date(now).toISOString(),
      ),
      held[thread].session_id,
    )
  const run = (fields: Record<string, unknown>) => {
    const id = P.newUlid()
    controls.onControl(
      {
        type: 'session.control',
        control_id: id,
        thread_id: 'work',
        action: 'type_command',
        source: 'builtin',
        ts: new Date(now).toISOString(),
        ...fields,
      } as never,
      () => undefined,
    )
    return id
  }
  const result = (id: string) => sent.find((f) => f.type === 'session.control.result' && f.control_id === id)
  /** The frames of one poll, `ms` later. */
  const poll = (ms: number) => {
    now += ms
    sent.length = 0
    controls.pollMain()
    return sent.map((f) => f.threads ?? f.thread_id)
  }
  return { home, controls, list, run, result, poll, sent }
}
const wakeOf = (home: string, thread: string): P.WakeFileT | null => takeWake(home, thread)

test('an unchanged list is only named on the beat, and goes whole when the relay lacks it or is an older one', () => {
  const w = world()
  w.controls.setRelayFeatures([P.SESSION_THREAD_COMMANDS_FEATURE, P.SESSION_INVENTORY_SAME_FEATURE])
  w.list(['deploy-acme'], 'work')
  w.list(['deploy-acme'], 'other')
  expect(w.poll(0)).toEqual(['work', 'other'])
  const [work, other] = w.sent.map((f) => f.id as string)
  expect([w.poll(55_000), w.poll(5_000), w.poll(5_000)]).toEqual([[], [[work, other]], []])
  w.controls.resendLists([other as string])
  expect(w.poll(5_000)).toEqual(['other'])
  w.list(['new-skill'], 'work')
  expect(w.poll(5_000)).toEqual(['work'])
  w.controls.setRelayFeatures([P.SESSION_THREAD_COMMANDS_FEATURE])
  expect([w.poll(0), w.poll(60_000)]).toEqual([
    ['work', 'other'],
    ['work', 'other'],
  ])
})

test('a skill typed in a thread is judged by that thread’s own list, never another’s, and written as a command wake with its line, for the runner to type into the stream', async () => {
  const w = world()
  w.controls.setRelayFeatures([P.SESSION_THREAD_COMMANDS_FEATURE])
  w.list(['deploy-acme'], 'work') // `other` has no list
  const refused = w.run({ source: 'user', thread_id: 'other', command: 'deploy-acme' })
  await Promise.resolve()
  expect(w.result(refused)).toMatchObject({ ok: false })
  expect([wakeOf(w.home, 'other'), wakeOf(w.home, 'work')]).toEqual([null, null])
  const id = w.run({ source: 'user', command: 'deploy-acme', args: 'staging' })
  await Promise.resolve()
  expect(w.result(id)).toMatchObject({ ok: true })
  expect(wakeOf(w.home, 'work')).toMatchObject({ action: 'command', reason: 'control', text: '/deploy-acme staging' })
})

test('the phone’s compact action: an old or far-future tap is refused as stale, like every other control, and writes no wake', async () => {
  for (const ts of [new Date(T0 - 3 * 60_000).toISOString(), new Date(T0 + 5 * 60_000).toISOString(), 'not a time']) {
    const t = world()
    const id = t.run({ action: 'compact', ts })
    await Promise.resolve()
    expect(t.result(id)).toMatchObject({ ok: false, code: 'control_stale' })
    expect(wakeOf(t.home, 'work')).toBeNull()
  }
})

test('each acknowledged SDK slash command survives until the runner reads it', async () => {
  const t = world()
  writeFileSync(
    join(t.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date(T0).toISOString(), workers_supported: true, reads_control: true },
      threads: {},
    }),
  )
  const accepted: string[] = []
  for (const args of ['keep the plan', 'keep the summary']) {
    const id = t.run({ command: 'compact', args })
    await Promise.resolve()
    expect(t.result(id)).toBeDefined()
    if ((t.result(id) as { ok?: boolean } | undefined)?.ok) accepted.push(`/compact ${args}`)
  }
  expect(accepted.length).toBeGreaterThan(0)
  const received = []
  for (let i = 0; i < accepted.length; i++) received.push(wakeOf(t.home, 'work')?.text)
  expect(received).toEqual(accepted)
})
