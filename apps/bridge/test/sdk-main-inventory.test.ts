// SDK Main's `/` list on its way to the app (session/sdk-main-inventory.ts): the bridge sends the list Main's host wrote as a
// `session.inventory` frame, again when it changes, and a typed skill from that list is handed to Main's host as its own slash command.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newUlid } from '@talos-app/protocol'
import { MAIN_COMMAND_FILE } from '../src/mcp-signin-files.ts'
import { inventoryFromSdkCommands } from '../src/sdk-thread/command-inventory.ts'
import { SessionControls } from '../src/session/controls.ts'
import {
  MAIN_INVENTORY_BEAT_MS,
  MainInventoryFeed,
  readMainInventory,
  writeMainInventory,
} from '../src/session/sdk-main-inventory.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})
const T0 = Date.parse('2026-12-14T12:00:00.000Z')
const EPOCH = '11111111-2222-3333-4444-555555555555'
const THREADS = [{ id: 'general', name: 'general', kind: 'chat' }]

function world(
  o: { mode?: 'live' | 'headless'; mainSdk?: boolean; staleMod?: ReturnType<typeof inventoryFromSdkCommands> } = {},
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-maininv-')))
  homes.push(home)
  let now = T0
  const sent: Record<string, unknown>[] = []
  const live = (epoch: string | undefined = EPOCH) => {
    mkdirSync(join(home, 'run'), { recursive: true })
    writeFileSync(
      join(home, 'run/main-sdk-live'),
      JSON.stringify({ session: 'sess-1', at: now, ...(epoch ? { epoch } : {}), busy: false }),
    )
  }
  const list = (names: string[], epoch = EPOCH) => {
    mkdirSync(join(home, 'run'), { recursive: true })
    writeMainInventory(
      home,
      epoch,
      inventoryFromSdkCommands(
        names.map((name) => ({ name })),
        new Date(now).toISOString(),
      ),
    )
  }
  const requests: string[] = []
  const ctx = {
    mode: o.mode ?? 'live',
    env: { mainSdk: o.mainSdk ?? true },
    paths: { home },
    clock: {
      now: () => now,
      setTimeout: (fn: () => void) => {
        // the bridge is waiting on Main's host: note the request it wrote, then let the time pass
        try {
          requests.push(JSON.parse(readFileSync(join(home, MAIN_COMMAND_FILE), 'utf8')).text)
        } catch {}
        now += 5_000
        setImmediate(fn)
        return 0
      },
      clearTimeout() {},
    },
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    config: {
      config: {
        session_models: ['default'],
        default_thread: 'general',
        dedicated: { enabled: false },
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
      snapshot: () => ({ live: false, ...(o.staleMod ? { inventory: o.staleMod } : {}) }),
      enqueue: () => true,
    },
  } as never
  return {
    home,
    ctx,
    sent,
    live,
    list,
    requests,
    advance: (ms: number) => {
      now += ms
    },
  }
}
const inventories = (sent: Record<string, unknown>[]) => sent.filter((f) => f.type === 'session.inventory')
const namesOf = (f: Record<string, unknown> | undefined) =>
  ((f?.inventory as { commands: { name: string }[] } | undefined)?.commands ?? []).map((c) => c.name)

describe('Main’s list reaches the app', () => {
  test('a skill the SDK lists is in the session.inventory frame, as a user row run as a message', () => {
    const w = world()
    w.live()
    w.list(['mine-this'])
    new MainInventoryFeed(w.ctx).tick()
    const [frame] = inventories(w.sent)
    expect(namesOf(frame)).toContain('mine-this')
    expect(namesOf(frame)).toContain('compact')
    const rows = (frame?.inventory as { commands: { name: string; source: string; route: string }[] } | undefined)
      ?.commands
    const row = rows?.find((c) => c.name === 'mine-this')
    expect(row).toMatchObject({ source: 'user', route: 'message' })
  })

  test('an unchanged list is not sent again until the beat; a changed one goes at once', () => {
    const w = world()
    w.live()
    w.list(['mine-this'])
    const feed = new MainInventoryFeed(w.ctx)
    feed.tick()
    feed.tick()
    expect(inventories(w.sent)).toHaveLength(1)
    w.list(['mine-this', 'fresh-one']) // the SDK pushed a new list
    feed.tick()
    expect(inventories(w.sent)).toHaveLength(2)
    expect(namesOf(inventories(w.sent)[1])).toContain('fresh-one')
    w.advance(MAIN_INVENTORY_BEAT_MS)
    w.live()
    feed.tick()
    expect(inventories(w.sent)).toHaveLength(3)
  })

  test('nothing is sent for a list of another run, with no live Main, off the SDK, or from a headless bridge', () => {
    const other = world()
    other.live()
    other.list(['mine-this'], 'aaaaaaaa-2222-3333-4444-555555555555')
    new MainInventoryFeed(other.ctx).tick()
    expect(other.sent).toEqual([])

    const dead = world()
    dead.list(['mine-this'])
    new MainInventoryFeed(dead.ctx).tick()
    expect(dead.sent).toEqual([])

    const cli = world({ mainSdk: false })
    cli.live()
    cli.list(['mine-this'])
    new MainInventoryFeed(cli.ctx).tick()
    expect(cli.sent).toEqual([])

    const headless = world({ mode: 'headless' })
    headless.live()
    headless.list(['mine-this'])
    new MainInventoryFeed(headless.ctx).tick()
    expect(headless.sent).toEqual([])
  })

  test('a file that is not an inventory is never read as one', () => {
    const w = world()
    w.live()
    mkdirSync(join(w.home, 'run'), { recursive: true })
    writeFileSync(
      join(w.home, 'run/main-sdk-inventory'),
      JSON.stringify({ epoch: EPOCH, inventory: { commands: 'x' } }),
    )
    expect(readMainInventory(w.home, EPOCH)).toBeUndefined()
    new MainInventoryFeed(w.ctx).tick()
    expect(w.sent).toEqual([])
  })

  test('a file past the size cap is never read, even when what it holds is a good inventory', () => {
    const w = world()
    w.live()
    w.list(['mine-this'])
    const path = join(w.home, 'run/main-sdk-inventory')
    expect(readMainInventory(w.home, EPOCH)?.commands.map((c) => c.name)).toContain('mine-this')
    const good = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...good, pad: 'x'.repeat(300 * 1024) }))
    expect(readMainInventory(w.home, EPOCH)).toBeUndefined()
  })
})

describe('a typed skill on SDK Main', () => {
  const control = (w: ReturnType<typeof world>, command: string, args?: string, source = 'user') => {
    const id = newUlid()
    const results: Record<string, unknown>[] = []
    new SessionControls(w.ctx).onControl(
      {
        type: 'session.control',
        control_id: id,
        thread_id: 'general',
        action: 'type_command',
        source,
        command,
        ...(args ? { args } : {}),
        ts: new Date(T0).toISOString(),
      } as never,
      () => undefined,
    )
    return { id, results }
  }
  const resultOf = (w: ReturnType<typeof world>, id: string) =>
    w.sent.find((f) => f.type === 'session.control.result' && f.control_id === id)
  /** Lets the control run to its recorded result (no clock: the fake clock fires its timers on the next turn of the loop). */
  const settle = async (w: ReturnType<typeof world>, id: string) => {
    for (let i = 0; i < 5000 && !resultOf(w, id); i++) await new Promise((r) => setImmediate(r))
  }

  test('a name Main’s session lists is handed to Main’s host as that slash command, with its arguments', async () => {
    const w = world()
    w.live()
    w.list(['mine-this'])
    const { id } = control(w, 'mine-this', 'the report')
    await settle(w, id)
    expect(w.requests).toContain('/mine-this the report')
    expect(resultOf(w, id)).toBeDefined()
  })

  test('a plugin command is handed to Main as its slash line under its plugin source', async () => {
    const w = world()
    w.live()
    w.list(['story-forge:logic-check'])
    const { id } = control(w, 'story-forge:logic-check', 'chapter two', 'plugin')
    await settle(w, id)
    expect(w.requests).toContain('/story-forge:logic-check chapter two')
    expect(resultOf(w, id)).toBeDefined() // the host here never answers; what matters is what it was asked
  })

  test('a leftover mod list that lacks the skill does not outrank the SDK list on SDK Main', async () => {
    const stale = inventoryFromSdkCommands([{ name: 'old-skill' }], new Date(T0).toISOString())
    const w = world({ staleMod: stale })
    w.live()
    w.list(['story-forge:logic-check'])
    const { id } = control(w, 'story-forge:logic-check', 'chapter two', 'plugin')
    await settle(w, id)
    expect(w.requests).toContain('/story-forge:logic-check chapter two')
    expect(resultOf(w, id)).toMatchObject({ code: 'worker_unavailable' }) // reached the host (it never answers here), not command_changed
  })

  test('a skill is typed only under its listed source: claimed as a built-in, or as a plugin, it is refused', async () => {
    const w = world()
    w.live()
    w.list(['mine-this'])
    for (const source of ['builtin', 'plugin']) {
      const { id } = control(w, 'mine-this', 'x', source)
      await settle(w, id)
      // a built-in claim for a skill is an app from before typed skills: told so, not "the list changed"
      expect(resultOf(w, id)).toMatchObject(
        source === 'builtin' ? { ok: false, code: 'command_not_allowed' } : { ok: false, code: 'command_changed' },
      )
    }
    expect(w.requests).toEqual([])
  })

  test('a built-in the session lists is still typed as a built-in, and not under another source', async () => {
    const w = world()
    w.live()
    w.list(['mine-this'])
    const ok = control(w, 'context', undefined, 'builtin')
    await settle(w, ok.id)
    expect(w.requests).toContain('/context')
    const bad = control(w, 'context', undefined, 'plugin')
    await settle(w, bad.id)
    expect(resultOf(w, bad.id)).toMatchObject({ ok: false, code: 'command_changed' })
  })

  test('a skill the SDK list marks at_mac_only is refused on SDK Main and nothing reaches Main', async () => {
    const w = world()
    w.live()
    const inv = inventoryFromSdkCommands([{ name: 'mine-this' }, { name: 'other' }], new Date(T0).toISOString())
    writeMainInventory(w.home, EPOCH, {
      ...inv,
      commands: inv.commands.map((c) => (c.name === 'mine-this' ? { ...c, at_mac_only: true } : c)),
    })
    const { id } = control(w, 'mine-this', 'x')
    await settle(w, id)
    expect(resultOf(w, id)).toMatchObject({ ok: false, code: 'command_not_allowed', text: 'Run this at the Mac.' })
    expect(w.requests).toEqual([])
    const ok = control(w, 'other', 'x')
    await settle(w, ok.id)
    expect(w.requests).toContain('/other x')
  })

  test('with no SDK list, a skill in a leftover mod list is refused and a built-in still passes', async () => {
    const stale = inventoryFromSdkCommands([{ name: 'old-skill' }], new Date(T0).toISOString())
    const w = world({ staleMod: stale })
    w.live() // no w.list(): Main has written no inventory
    const bad = control(w, 'old-skill', 'x')
    await settle(w, bad.id)
    expect(resultOf(w, bad.id)).toMatchObject({ ok: false, code: 'command_changed' })
    expect(w.requests).toEqual([])
    const ok = control(w, 'context', undefined, 'builtin')
    await settle(w, ok.id)
    expect(w.requests).toContain('/context')
  })

  test('a name the session does not list is refused and nothing reaches Main', async () => {
    const w = world()
    w.live()
    w.list(['mine-this'])
    const { id } = control(w, 'not-listed')
    await settle(w, id)
    expect(w.requests).toEqual([])
    expect(resultOf(w, id)).toMatchObject({ ok: false, code: 'command_changed' })
  })
})
