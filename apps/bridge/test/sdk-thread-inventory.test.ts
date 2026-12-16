// An SDK thread's own `/` list on its way to the app (session/sdk-thread-inventory.ts), gated on session-thread-commands/1: with the feature the
// bridge sends one `session.thread_inventory` frame per changed list and judges a typed skill against it; without it nothing new goes out
// and the thread keeps the fixed list of built-ins.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ATTEST_FEATURE,
  newUlid,
  SESSION_THREAD_COMMANDS_FEATURE,
  SessionInventory,
  type WakeFileT,
} from '@talos-app/protocol'
import { bridgeFeatures } from '../src/handshake.ts'
import { inventoryFromSdkCommands } from '../src/sdk-thread/command-inventory.ts'
import {
  readThreadInventory,
  THREAD_INVENTORY_DIR,
  THREAD_INVENTORY_MAX_BYTES,
  writeThreadInventory,
} from '../src/sdk-thread/command-share.ts'
import { SessionControls } from '../src/session/controls.ts'
import { THREAD_INVENTORY_BEAT_MS, THREAD_INVENTORY_POLL_MS } from '../src/session/sdk-thread-inventory.ts'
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
const namesOf = (f: Record<string, unknown> | undefined) =>
  ((f?.inventory as { commands: { name: string }[] } | undefined)?.commands ?? []).map((c) => c.name)
const wakeOf = (home: string, thread: string): WakeFileT | null => takeWake(home, thread)

describe('the feature', () => {
  test('the hello lists it once, before attest/1 which stays last', () => {
    expect(SESSION_THREAD_COMMANDS_FEATURE).toBe('session-thread-commands/1')
    const f = bridgeFeatures({})
    expect(f.filter((x) => x === SESSION_THREAD_COMMANDS_FEATURE)).toHaveLength(1)
    expect(f.indexOf(SESSION_THREAD_COMMANDS_FEATURE)).toBeLessThan(f.indexOf(ATTEST_FEATURE))
  })
})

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

  test('an unchanged list is not sent again until the beat; a changed one (commands_changed) goes at once', () => {
    const w = world()
    w.controls.setRelayFeatures([SESSION_THREAD_COMMANDS_FEATURE])
    w.list(['one'])
    w.poll()
    w.advance(THREAD_INVENTORY_POLL_MS)
    w.poll()
    expect(w.frames()).toHaveLength(1)
    w.list(['one', 'two'])
    w.advance(THREAD_INVENTORY_POLL_MS)
    w.poll()
    expect(w.frames()).toHaveLength(2)
    expect(namesOf(w.frames().at(-1))).toContain('two')
    w.advance(THREAD_INVENTORY_BEAT_MS)
    w.poll()
    expect(w.frames()).toHaveLength(3) // the beat: a relay or app that came later learns it
  })
})

describe('without the feature nothing new is sent, and the old behaviour holds', () => {
  test('no frame goes out for a relay that does not list it, however many lists there are', () => {
    const w = world()
    w.controls.setRelayFeatures(['schedules/1', 'thread-sessions/1'])
    w.list(['deploy-acme'])
    w.poll()
    w.advance(THREAD_INVENTORY_BEAT_MS)
    w.poll()
    expect(w.frames()).toEqual([])
  })

  test('a skill typed for the thread is refused as before (the fixed list does not hold it), and writes no wake', async () => {
    const w = world()
    w.controls.setRelayFeatures([])
    w.list(['deploy-acme'])
    const id = w.run('work', 'deploy-acme', 'staging')
    await new Promise((r) => setTimeout(r, 20))
    expect(w.result(id)).toMatchObject({ ok: false })
    expect(wakeOf(w.home, 'work')).toBeNull()
  })

  test('a built-in still passes on the fixed list', async () => {
    const w = world()
    const id = w.run('work', 'compact', undefined, 'builtin')
    await new Promise((r) => setTimeout(r, 20))
    expect(w.result(id)).toMatchObject({ ok: true })
    expect(wakeOf(w.home, 'work')?.text).toBe('/compact')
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

  test('a thread that is not an SDK thread keeps the fixed list, whatever lists exist', async () => {
    const w = world()
    w.controls.setRelayFeatures([SESSION_THREAD_COMMANDS_FEATURE])
    w.list(['deploy-acme'], 'work')
    const id = w.run('pane', 'deploy-acme')
    await new Promise((r) => setTimeout(r, 20))
    expect(w.result(id)).toMatchObject({ ok: false })
  })
})

describe('a bad list is dropped', () => {
  const dir = (home: string) => join(home, THREAD_INVENTORY_DIR)

  test('round trip, then an oversize file, malformed JSON, a row that does not fit, another thread’s file and a link are not read', () => {
    const w = world()
    w.list(['ok-skill'])
    expect(readThreadInventory(w.home, 'work')?.commands.some((c) => c.name === 'ok-skill')).toBe(true)
    const file = join(dir(w.home), 'work.json')
    writeFileSync(file, `{"thread_id":"work","pad":"${'x'.repeat(THREAD_INVENTORY_MAX_BYTES)}"}`)
    expect(readThreadInventory(w.home, 'work')).toBeUndefined()
    writeFileSync(file, '{not json')
    expect(readThreadInventory(w.home, 'work')).toBeUndefined()
    const good = inventoryFromSdkCommands([{ name: 'ok-skill' }], new Date(T0).toISOString())
    const badRow = { ...good, commands: [{ ...good.commands[0], source: 'weird' }] }
    writeFileSync(file, JSON.stringify({ thread_id: 'work', inventory: badRow }))
    expect(readThreadInventory(w.home, 'work')).toBeUndefined()
    const tooMany = { ...good, commands: Array.from({ length: 401 }, () => good.commands[0]) }
    writeFileSync(file, JSON.stringify({ thread_id: 'work', inventory: tooMany }))
    expect(readThreadInventory(w.home, 'work')).toBeUndefined()
    writeFileSync(file, JSON.stringify({ thread_id: 'pane', inventory: good }))
    expect(readThreadInventory(w.home, 'work')).toBeUndefined()
    rmSync(file)
    writeFileSync(join(w.home, 'elsewhere.json'), JSON.stringify({ thread_id: 'work', inventory: good }))
    symlinkSync(join(w.home, 'elsewhere.json'), file)
    expect(readThreadInventory(w.home, 'work')).toBeUndefined()
  })

  test('a name that is no thread id writes and reads nothing', () => {
    const w = world()
    mkdirSync(dir(w.home), { recursive: true })
    writeThreadInventory(
      w.home,
      '../escape',
      inventoryFromSdkCommands([{ name: 'x' }], new Date(T0).toISOString()),
      'sess-x',
    )
    expect(readdirSync(dir(w.home))).toEqual([])
    expect(readThreadInventory(w.home, '../escape')).toBeUndefined()
  })

  test('a broken file for SDK thread A sends nothing for A, and B’s frame still goes out', () => {
    const w = world()
    w.controls.setRelayFeatures([SESSION_THREAD_COMMANDS_FEATURE])
    w.list(['b-skill'], 'other')
    writeFileSync(join(dir(w.home), 'work.json'), '{broken') // A is first in config order
    w.poll()
    expect(w.frames().map((f) => f.thread_id)).toEqual(['other'])
    expect(namesOf(w.frames()[0])).toContain('b-skill')
  })
})

describe('a list belongs to the session that wrote it', () => {
  test('an id reused after the thread was deleted does not serve the old list', async () => {
    const w = world()
    w.controls.setRelayFeatures([SESSION_THREAD_COMMANDS_FEATURE])
    w.list(['old-skill'])
    w.poll()
    expect(w.frames()).toHaveLength(1)
    w.hold('work', 'sess-work-2') // deleted, then a new thread took the id: the runner holds another session now
    w.advance(THREAD_INVENTORY_BEAT_MS)
    w.poll()
    expect(w.frames()).toHaveLength(1) // nothing new went out
    expect(readThreadInventory(w.home, 'work')).toBeUndefined()
    const id = w.run('work', 'old-skill')
    await new Promise((r) => setTimeout(r, 20))
    expect(w.result(id)).toMatchObject({ ok: false })
    w.list(['new-skill']) // the new session shares its own list
    w.advance(THREAD_INVENTORY_POLL_MS)
    w.poll()
    expect(namesOf(w.frames().at(-1))).toContain('new-skill')
    expect(namesOf(w.frames().at(-1))).not.toContain('old-skill')
  })

  test('a thread the runner holds no session for serves nothing', () => {
    const w = world()
    w.controls.setRelayFeatures([SESSION_THREAD_COMMANDS_FEATURE])
    w.list(['old-skill'])
    w.hold('work', undefined)
    w.poll()
    expect(w.frames()).toEqual([])
  })
})
