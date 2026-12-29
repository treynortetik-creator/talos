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
import { MainInventoryFeed, writeMainInventory } from '../src/session/sdk-main-inventory.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})
const T0 = Date.parse('2026-12-14T12:00:00.000Z')
const EPOCH = '11111111-2222-3333-4444-555555555555'
const THREADS = [{ id: 'general', name: 'general', kind: 'chat' }]

function world() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-maininv-')))
  homes.push(home)
  let now = T0
  const link = { online: true }
  const sent: Record<string, unknown>[] = []
  const live = (epoch: string | undefined = EPOCH) => {
    mkdirSync(join(home, 'run'), { recursive: true })
    writeFileSync(
      join(home, 'run/main-sdk-live'),
      JSON.stringify({ session: 'sess-1', at: now, ...(epoch ? { epoch } : {}), busy: false }),
    )
  }
  const list = (names: string[]) =>
    writeMainInventory(
      home,
      EPOCH,
      inventoryFromSdkCommands(
        names.map((name) => ({ name })),
        new Date(now).toISOString(),
      ),
    )
  const requests: string[] = []
  const ctx = {
    mode: 'live',
    env: { mainSdk: true },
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
      sendEphemeral: (f: Record<string, unknown>) => link.online && sent.push(f) > 0,
      sendDurable: async (f: Record<string, unknown>) => void sent.push(f),
    },
    mod: {
      liveState: () => undefined,
      liveInventory: () => undefined,
      snapshot: () => ({ live: false }),
      enqueue: () => true,
    },
  } as never
  return { home, ctx, sent, live, list, requests, link }
}

test('a changed list retries after a failed send and repeats once after the same ready', () => {
  const w = world()
  const feed = new MainInventoryFeed(w.ctx)
  w.live()
  feed.setRelayFeatures([])
  w.list(['first'])
  feed.tick()
  w.link.online = false
  w.list(['mine-this'])
  feed.tick()
  feed.setRelayFeatures([])
  feed.tick()
  w.link.online = true
  feed.tick()
  expect(w.sent).toHaveLength(2)
  feed.setRelayFeatures([])
  feed.tick()
  feed.tick()
  expect(w.sent).toHaveLength(3)
  const mine = expect.objectContaining({ name: 'mine-this', source: 'user', route: 'message' })
  const compact = expect.objectContaining({ name: 'compact' })
  for (const frame of w.sent.slice(1))
    expect(frame).toMatchObject({
      type: 'session.inventory',
      inventory: { commands: expect.arrayContaining([mine, compact]) },
    })
})

describe('a typed skill on SDK Main', () => {
  const control = (w: ReturnType<typeof world>, command: string, args?: string, source = 'user') => {
    const id = newUlid()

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
    return { id }
  }
  const resultOf = (w: ReturnType<typeof world>, id: string) =>
    w.sent.find((f) => f.type === 'session.control.result' && f.control_id === id)
  /** Lets the control run to its recorded result (no clock: the fake clock fires its timers on the next turn of the loop). */
  const settle = async (w: ReturnType<typeof world>, id: string) => {
    for (let i = 0; i < 5000 && !resultOf(w, id); i++) await new Promise((r) => setImmediate(r))
  }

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
    expect(resultOf(w, id)).toMatchObject({ ok: false, code: 'command_not_allowed' })
    expect(w.requests).toEqual([])
    const ok = control(w, 'other', 'x')
    await settle(w, ok.id)
    expect(w.requests).toContain('/other x')
  })
})
