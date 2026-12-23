// An SDK thread's own `/` list on its way to the app (session/sdk-thread-inventory.ts), gated on session-thread-commands/1: with the feature the
// bridge sends one `session.thread_inventory` frame per changed list and judges a typed skill against it; without it nothing new goes out
// and the thread keeps the fixed list of built-ins.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newUlid, SESSION_THREAD_COMMANDS_FEATURE, SessionInventory, type WakeFileT } from '@talos-app/protocol'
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
  let now = T0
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
  const hold = (thread: string, session: string | undefined) => {
    if (session) held[thread] = session
    else delete held[thread]
    writeHeld()
  }
  const poll = () => controls.pollMain()
  const advance = (ms: number) => {
    now += ms
  }
  const run = (thread: string, command: string, args?: string, source = 'user') => {
    const id = newUlid()
    controls.onControl(
      {
        type: 'session.control',
        control_id: id,
        thread_id: thread,
        action: 'type_command',
        source,
        command,
        ...(args ? { args } : {}),
        ts: new Date(now).toISOString(),
      } as never,
      () => undefined,
    )
    return id
  }
  const result = (id: string) => sent.find((f) => f.type === 'session.control.result' && f.control_id === id)
  const frames = () => sent.filter((f) => f.type === 'session.thread_inventory')
  return { home, controls, sent, list, hold, poll, advance, run, result, frames }
}
const wakeOf = (home: string, thread: string): WakeFileT | null => takeWake(home, thread)

describe('with the feature, the thread’s list reaches the app', () => {
  test('one session.thread_inventory frame for the SDK thread, with its skill as a user row and the thread id of its lead', () => {
    const w = world()
    w.controls.setRelayFeatures([SESSION_THREAD_COMMANDS_FEATURE])
    w.list(['deploy-acme'])
    w.poll()
    const [f] = w.frames()
    expect(w.frames()).toHaveLength(1)
    expect(f).toMatchObject({ type: 'session.thread_inventory', thread_id: 'work' })
    expect(SessionInventory.safeParse(f?.inventory).success).toBe(true)
    const row = (f!.inventory as { commands: Array<Record<string, unknown>> }).commands.find(
      (c) => c.name === 'deploy-acme',
    )
    expect(row).toMatchObject({ source: 'user', route: 'message' })
    // a thread that is not an SDK thread sends none
    expect(w.frames().some((x) => x.thread_id === 'pane')).toBe(false)
  })
})

describe('a skill typed in the thread', () => {
  test('is accepted against the thread’s own list and written as a command wake with its line, for the runner to type into the stream', async () => {
    const w = world()
    w.controls.setRelayFeatures([SESSION_THREAD_COMMANDS_FEATURE])
    w.list(['deploy-acme'])
    const id = w.run('work', 'deploy-acme', 'staging')
    await new Promise((r) => setTimeout(r, 20))
    expect(w.result(id)).toMatchObject({ ok: true })
    expect(wakeOf(w.home, 'work')).toMatchObject({ action: 'command', reason: 'control', text: '/deploy-acme staging' })
  })

  test('a name the thread’s list does not hold still fails', async () => {
    const w = world()
    w.controls.setRelayFeatures([SESSION_THREAD_COMMANDS_FEATURE])
    w.list(['deploy-acme'])
    const id = w.run('work', 'nothing-here')
    await new Promise((r) => setTimeout(r, 20))
    expect(w.result(id)).toMatchObject({ ok: false })
    expect(wakeOf(w.home, 'work')).toBeNull()
  })

  test('another SDK thread’s list is never used: B has no list while A has one, and a skill typed for B fails', async () => {
    const w = world()
    w.controls.setRelayFeatures([SESSION_THREAD_COMMANDS_FEATURE])
    w.list(['deploy-acme'], 'work') // A
    const id = w.run('other', 'deploy-acme') // B
    await new Promise((r) => setTimeout(r, 20))
    expect(w.result(id)).toMatchObject({ ok: false })
    expect(wakeOf(w.home, 'other')).toBeNull()
    expect(wakeOf(w.home, 'work')).toBeNull()
  })
})
