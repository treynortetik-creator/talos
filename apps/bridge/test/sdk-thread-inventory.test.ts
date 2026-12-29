// An SDK thread's own `/` list on its way to the app (session/sdk-thread-inventory.ts), gated on session-thread-commands/1: with the feature the
// bridge sends one `session.thread_inventory` frame per changed list and judges a typed skill against it; without it nothing new goes out
// and the thread keeps the fixed list of built-ins.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newUlid, SESSION_THREAD_COMMANDS_FEATURE, type WakeFileT } from '@talos-app/protocol'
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

function world() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-threadinv-')))
  homes.push(home)
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ threads: THREADS, default_thread: 'general', dedicated: { enabled: true } }),
  )
  // the runner's file: the session each SDK thread holds now (a list is served only while its stamp is that session)
  const held: Record<string, string> = { work: 'sess-work-1', other: 'sess-other-1' }
  const writeHeld = () =>
    writeFileSync(
      join(home, 'sdk-workers.json'),
      JSON.stringify({
        threads: Object.fromEntries(Object.entries(held).map(([k, v]) => [k, { session_id: v }])),
      }),
    )
  writeHeld()
  const now = T0
  const sent: Record<string, unknown>[] = []
  const ctx = {
    mode: 'live',
    env: {},
    paths: { home },
    clock: { now: () => now, setTimeout: () => 0, clearTimeout() {} },
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    config: {
      config: {
        session_models: ['default'],
        default_thread: 'general',
        dedicated: { enabled: true },
        threads: THREADS,
      },
      thread: (id: string) => THREADS.find((t) => t.id === id),
    },
    store: { kvGet: () => undefined, kvSet() {}, kvDelete() {}, addMessage: () => undefined },
    transport: {
      sendEphemeral: (f: Record<string, unknown>) => void sent.push(f),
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
  const list = (names: string[], thread = 'work', session = held[thread] as string) =>
    writeThreadInventory(
      home,
      thread,
      inventoryFromSdkCommands(
        names.map((name) => ({ name, description: `the ${name} skill` })),
        new Date(now).toISOString(),
      ),
      session,
    )
  const run = (fields: Record<string, unknown>) => {
    const id = newUlid()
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
  return { home, controls, list, run, result }
}
const wakeOf = (home: string, thread: string): WakeFileT | null => takeWake(home, thread)

describe('a skill typed in the thread', () => {
  test('is accepted against the thread’s own list and written as a command wake with its line, for the runner to type into the stream', async () => {
    const w = world()
    w.controls.setRelayFeatures([SESSION_THREAD_COMMANDS_FEATURE])
    w.list(['deploy-acme'])
    const id = w.run({ source: 'user', command: 'deploy-acme', args: 'staging' })
    await Promise.resolve()
    expect(w.result(id)).toMatchObject({ ok: true })
    expect(wakeOf(w.home, 'work')).toMatchObject({ action: 'command', reason: 'control', text: '/deploy-acme staging' })
  })

  test('another SDK thread’s list is never used: B has no list while A has one, and a skill typed for B fails', async () => {
    const w = world()
    w.controls.setRelayFeatures([SESSION_THREAD_COMMANDS_FEATURE])
    w.list(['deploy-acme'], 'work') // A
    const id = w.run({ source: 'user', thread_id: 'other', command: 'deploy-acme' }) // B
    await Promise.resolve()
    expect(w.result(id)).toMatchObject({ ok: false })
    expect(wakeOf(w.home, 'other')).toBeNull()
    expect(wakeOf(w.home, 'work')).toBeNull()
  })
})
describe('the phone’s compact action', () => {
  test('an old or far-future tap is refused as stale, like every other control, and writes no wake', async () => {
    for (const ts of [new Date(T0 - 3 * 60_000).toISOString(), new Date(T0 + 5 * 60_000).toISOString(), 'not a time']) {
      const t = world()
      const id = t.run({ action: 'compact', ts })
      await Promise.resolve()
      expect(t.result(id)).toMatchObject({ ok: false, code: 'control_stale' })
      expect(wakeOf(t.home, 'work')).toBeNull()
    }
  })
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
