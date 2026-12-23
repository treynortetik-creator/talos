// The hub half of a slash command for an SDK thread: a typed built-in or the phone's `compact` action becomes a `command` wake
// (workers/<thread>/control) that the SDK runner reads (sdk-thread/wiring.ts; its test is sdk-thread/slash-wake.test.ts). A thread
// that is not an SDK thread keeps its old path.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newUlid, type WakeFileT } from '@talos-app/protocol'
import { SessionControls } from '../src/session/controls.ts'
import { TYPED_WORDS } from '../src/session/typed-command.ts'
import { writeControl } from '../src/worker/files.ts'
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

  test('a second command, or one typed while a restart waits, is refused in plain words and replaces nothing (#1821)', async () => {
    const t = setup()
    t.run({ command: 'compact' })
    await new Promise((r) => setTimeout(r, 20))
    const second = t.run({ command: 'usage' })
    await new Promise((r) => setTimeout(r, 20))
    expect(t.result(second)).toMatchObject({ ok: false, text: TYPED_WORDS.commandPending })
    expect(wakeOf(t.home, 'work')?.text).toBe('/compact')
    writeControl(t.home, {
      v: 1,
      thread_id: 'work',
      message_ids: [],
      at: new Date(NOW).toISOString(),
      reason: 'control',
      action: 'restart',
    })
    const third = t.run({ command: 'compact' })
    await new Promise((r) => setTimeout(r, 20))
    expect(t.result(third)).toMatchObject({ ok: false, text: TYPED_WORDS.commandPending })
    expect(wakeOf(t.home, 'work')?.action).toBe('restart')
  })
})

describe('the phone’s compact action', () => {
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
