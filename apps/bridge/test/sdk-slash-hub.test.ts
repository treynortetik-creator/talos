// The hub half of a slash command for an SDK thread: a typed built-in or the phone's `compact` action becomes a `command` wake
// (workers/<thread>/control) that the SDK runner reads (sdk-thread/wiring.ts; its test is sdk-thread/slash-wake.test.ts). A thread
// that is not an SDK thread keeps its old path.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newUlid, WAKE_COMMAND_MAX, type WakeFileT } from '@talos-app/protocol'
import { SessionControls } from '../src/session/controls.ts'
import { TYPED_WORDS } from '../src/session/typed-command.ts'
import { takeWake } from '../src/worker-lifecycle/index.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})
const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const THREADS = [
  { id: 'general', name: 'general', kind: 'chat' },
  { id: 'work', name: 'work', kind: 'chat', session: 'dedicated', runtime: 'sdk' },
  { id: 'child', name: 'Child', kind: 'fixed', parent_id: 'work' },
  { id: 'shared', name: 'Shared', kind: 'fixed', runtime: 'sdk' },
  { id: 'old', name: 'Old', kind: 'fixed', archived: true, session: 'dedicated', runtime: 'sdk' },
  { id: 'pane', name: 'pane', kind: 'chat', session: 'dedicated' },
]

function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-slashhub-')))
  homes.push(home)
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ threads: THREADS, default_thread: 'general', dedicated: { enabled: true } }),
  )
  const sent: Record<string, unknown>[] = []
  const kv = new Map<string, string>()
  const enqueued: unknown[] = []
  const ctx = {
    paths: { home },
    clock: { now: () => NOW, setTimeout: () => 0, clearTimeout() {} },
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
    store: {
      kvGet: (k: string) => kv.get(k),
      kvSet: (k: string, v: string) => void kv.set(k, v),
      kvDelete: (k: string) => void kv.delete(k),
      addMessage: () => undefined,
    },
    transport: { sendDurable: async (f: Record<string, unknown>) => void sent.push(f) },
    mod: {
      liveState: () => undefined,
      liveInventory: () => undefined,
      snapshot: () => ({ live: false }),
      enqueue: (c: unknown) => {
        enqueued.push(c)
        return true
      },
    },
  } as never
  const s = new SessionControls(ctx)
  const run = (fields: Record<string, unknown>) => {
    const id = newUlid()
    s.onControl(
      {
        type: 'session.control',
        control_id: id,
        thread_id: 'work',
        action: 'type_command',
        source: 'builtin',
        ts: new Date(NOW).toISOString(),
        ...fields,
      } as never,
      () => undefined,
    )
    return id
  }
  const result = (id: string) => sent.find((f) => f.type === 'session.control.result' && f.control_id === id)
  return { home, run, result, enqueued }
}
const wakeOf = (home: string, thread: string): WakeFileT | null => takeWake(home, thread)

describe('a typed command for an SDK thread', () => {
  test('/compact writes a command wake for the thread and answers the owner at once with the pane’s "typed" line', async () => {
    const t = setup()
    const id = t.run({ action: 'type_command', command: 'compact', args: 'keep the plan' })
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 20))
    expect(t.result(id)).toMatchObject({ ok: true, text: TYPED_WORDS.typed('/compact keep the plan') })
    expect(wakeOf(t.home, 'work')).toMatchObject({
      thread_id: 'work',
      action: 'command',
      reason: 'control',
      text: '/compact keep the plan',
      message_ids: [],
    })
    expect(t.enqueued).toEqual([])
  })

  test.each(['compact', 'type_command'])('%s targets the SDK lead of a shared child', async (action) => {
    const t = setup()
    const id = t.run({ thread_id: 'child', action, command: 'compact' })
    await Promise.resolve()
    expect(t.result(id)).toMatchObject({ ok: true })
    expect(wakeOf(t.home, 'work')?.text).toBe('/compact')
  })

  test('a shared thread with an old SDK setting writes no worker command', async () => {
    const t = setup()
    const id = t.run({ thread_id: 'shared', command: 'compact' })
    await Promise.resolve()
    await Promise.resolve()
    expect(t.result(id)).toMatchObject({ ok: false })
    expect(wakeOf(t.home, 'shared')).toBeNull()
  })

  test('a thread that is not an SDK thread writes no wake', async () => {
    const t = setup()
    const id = t.run({ thread_id: 'pane', action: 'type_command', command: 'compact' })
    await new Promise((r) => setTimeout(r, 20))
    expect(t.result(id)).toMatchObject({ ok: false, text: TYPED_WORDS.notRunning })
    expect(wakeOf(t.home, 'pane')).toBeNull()
  })

  test('a line too long for a wake is refused and writes nothing', async () => {
    const t = setup()
    const id = t.run({ action: 'type_command', command: 'compact', args: 'x'.repeat(WAKE_COMMAND_MAX) })
    await new Promise((r) => setTimeout(r, 20))
    expect(t.result(id)).toMatchObject({ ok: false })
    expect(wakeOf(t.home, 'work')).toBeNull()
  })
})

describe('the phone’s compact action', () => {
  test('on an SDK thread it is the same command wake, and the mod is not asked', async () => {
    const t = setup()
    const id = t.run({ action: 'compact', args: 'keep the plan' })
    await new Promise((r) => setTimeout(r, 20))
    expect(t.result(id)).toMatchObject({ ok: true, text: TYPED_WORDS.typed('/compact keep the plan') })
    expect(wakeOf(t.home, 'work')).toMatchObject({ action: 'command', text: '/compact keep the plan' })
    expect(t.enqueued).toEqual([])
  })

  test('on a pane thread it still goes to Main’s mod and writes no wake', async () => {
    const t = setup()
    t.run({ thread_id: 'pane', action: 'compact' })
    await new Promise((r) => setTimeout(r, 20))
    expect(wakeOf(t.home, 'pane')).toBeNull()
    expect(readdirSync(t.home).includes('workers')).toBe(false)
  })

  test('an old or far-future tap is refused as stale, like every other control, and writes no wake', async () => {
    for (const ts of [
      new Date(NOW - 3 * 60_000).toISOString(),
      new Date(NOW + 5 * 60_000).toISOString(),
      'not a time',
    ]) {
      const t = setup()
      const id = t.run({ action: 'compact', ts })
      await new Promise((r) => setTimeout(r, 20))
      expect(t.result(id)).toMatchObject({ ok: false, code: 'control_stale' })
      expect(wakeOf(t.home, 'work')).toBeNull()
    }
  })

  test('arguments with a control character are refused', async () => {
    const t = setup()
    const id = t.run({ action: 'compact', args: 'a\nb' })
    await new Promise((r) => setTimeout(r, 20))
    expect(t.result(id)).toMatchObject({ ok: false, code: 'args_invalid' })
    expect(wakeOf(t.home, 'work')).toBeNull()
  })
})

test('each acknowledged SDK slash command survives until the runner reads it', async () => {
  const t = setup()
  writeFileSync(
    join(t.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date(NOW).toISOString(), workers_supported: true, reads_control: true },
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
