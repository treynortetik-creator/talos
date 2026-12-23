// WP-C2 bridge side (docs/CLAUDE-CODE.md C2.3): talos_mod_hello / talos_mod_sync. The mod is the only caller; the key is
// hygiene, the boundary is the bridge, so nothing here lets mod data allow anything (it only informs and refuses).
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { MOD_LIVE_WINDOW_MS, ModSyncResponse, parseFrame, SessionInventory, SessionState } from '@talos-app/protocol'
import { type FakeClock, FakeMod, fakeClock } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { nullLogger } from '../src/log.ts'
import { type ModEventSink, ModLink } from '../src/mod/link.ts'
import { type Harness, startHarness } from './helpers.ts'
import { helloArgs, signedSync, signingLink } from './mod-sign.ts'

const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const ULID = '01JBF3V7Q8K2M4N6P8R0S2T4V6'

type Rig = {
  clock: FakeClock
  link: ModLink
  /** The unwrapped link: calls go in exactly as given. */
  raw: ModLink
  states: unknown[]
  inventories: unknown[]
  events: unknown[]
  results: unknown[]
  logs: string[]
  mod: FakeMod
  /** The key file's contents: what the real mod reads with $.fs. */
  file: () => string
}

function rig(
  opts: {
    extraCommands?: Array<{ name: string; description: string; source: string }>
    approving?: () => string[]
  } = {},
): Rig {
  const clock = fakeClock()
  const states: unknown[] = []
  const inventories: unknown[] = []
  const events: unknown[] = []
  const results: unknown[] = []
  const logs: string[] = []
  const sink: ModEventSink = {
    state: (s) => states.push(s),
    inventory: (i) => inventories.push(i),
    event: (e) => events.push(e),
    result: (r) => results.push(r),
  }
  const log = {
    debug: (m: string, f?: object) => logs.push(JSON.stringify({ m, ...f })),
    info: (m: string, f?: object) => logs.push(JSON.stringify({ m, ...f })),
    warn: (m: string, f?: object) => logs.push(JSON.stringify({ m, ...f })),
    error: (m: string, f?: object) => logs.push(JSON.stringify({ m, ...f })),
    security: (m: string, f?: object) => logs.push(JSON.stringify({ m, ...f })),
  }
  let secret = ''
  const raw = new ModLink({
    clock,
    log,
    sink,
    approvingPlugins: opts.approving ?? (() => []),
    keys: {
      read: () => secret,
      write: (k) => {
        secret = k
      },
    },
  })
  const link = signingLink(raw, () => clock.now())
  const mod = new FakeMod({ clock, ...opts })
  return { clock, link, raw, states, inventories, events, results, logs, mod, file: () => secret }
}

/** The mod's way in: read the key file, say hello with it, read the file again (hello rotated it). */
const keyOf = (r: Rig): string => {
  const h = r.link.hello(r.file())
  if (!h.ok) throw new Error(h.message)
  return r.file()
}

describe('hello and the key', () => {
  test('hello needs the key file as proof, returns no secret, and rotates the file', () => {
    const r = rig()
    const before = r.file()
    expect(before).toMatch(/^[A-Za-z0-9_-]{43}$/)
    for (const bad of [undefined, null, '', 7, 'A'.repeat(43), 'short', {}, { ts: 1, proof: 'x' }]) {
      expect(r.raw.hello(bad)).toMatchObject({ ok: false })
    }
    const h = r.link.hello(before)
    expect(h).toEqual({ ok: true })
    expect(JSON.stringify(h)).not.toMatch(/[A-Za-z0-9_-]{43}/)
    expect(r.file()).not.toBe(before)
    expect(r.file()).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  test('the file key alone cannot sync: hello must come first, and the pre-hello key is void after it', () => {
    const r = rig()
    const file = r.file()
    expect(r.link.sync(r.mod.syncRequest(file))).toMatchObject({ ok: false, code: 'unauthorized' })
    r.link.hello(file)
    expect(r.link.sync(r.mod.syncRequest(file))).toMatchObject({ ok: false, code: 'unauthorized' })
    expect(r.link.sync(r.mod.syncRequest(r.file())).ok).toBe(true)
  })

  test('a store that cannot be written stops the bridge at startup, and a failed rotation refuses the hello', () => {
    const clock = fakeClock()
    const log = { debug() {}, info() {}, warn() {}, error() {}, security() {} }
    const sink: ModEventSink = { state() {}, inventory() {} }
    expect(
      () =>
        new ModLink({
          clock,
          log,
          sink,
          keys: {
            read: () => undefined,
            write: () => {
              throw new Error('read-only')
            },
          },
        }),
    ).toThrow()
    let n = 0
    let secret = ''
    const link = new ModLink({
      clock,
      log,
      sink,
      keys: {
        read: () => secret,
        write: (k) => {
          if (n++ > 0) throw new Error('disk full')
          secret = k
        },
      },
    })
    expect(link.hello(secret)).toMatchObject({ ok: false })
    expect(link.live).toBe(false)
  })

  test('a second hello while a mod is live is refused (the model cannot take the key)', () => {
    const r = rig()
    keyOf(r)
    expect(r.link.hello(r.file()).ok).toBe(false) // even with the right proof
    r.clock.advance(MOD_LIVE_WINDOW_MS - 1)
    expect(r.link.hello(r.file()).ok).toBe(false)
  })

  test('hello is allowed again after 30 s without a sync, rotates the key and voids the old one', () => {
    const r = rig()
    const k1 = keyOf(r)
    expect(r.link.sync(r.mod.syncRequest(k1)).ok).toBe(true)
    r.clock.advance(MOD_LIVE_WINDOW_MS + 1)
    const k2 = keyOf(r)
    expect(k2).not.toBe(k1)
    const old = r.link.sync(r.mod.syncRequest(k1))
    expect(old).toMatchObject({ ok: false, code: 'unauthorized' })
    expect(r.link.sync(r.mod.syncRequest(k2)).ok).toBe(true)
  })

  test('a key that has gone 30 s without a sync is dead even if nobody said hello since', () => {
    const r = rig()
    const k = keyOf(r)
    r.clock.advance(MOD_LIVE_WINDOW_MS + 1)
    expect(r.link.sync(r.mod.syncRequest(k))).toMatchObject({ ok: false, code: 'unauthorized' })
  })

  test('the key never reaches the log, even when a bad one is tried', () => {
    const r = rig()
    const k = keyOf(r)
    r.link.sync({ ...r.mod.syncRequest(k), mod_key: 'x'.repeat(43) })
    r.link.sync({ mod_key: 'short' })
    r.link.sync(null)
    expect(r.logs.join('\n')).not.toContain(k)
    expect(r.logs.join('\n')).not.toContain('x'.repeat(43))
    expect(r.logs.some((l) => l.includes('bad mod key'))).toBe(true)
  })
})

describe('sync authentication', () => {
  test('a wrong, short, missing or non-string key is unauthorized and nothing is stored or sent', () => {
    const r = rig()
    keyOf(r)
    for (const bad of [
      { mod_key: 'A'.repeat(43) },
      { mod_key: 'short' },
      {},
      { mod_key: 7 },
      null,
      'str',
      [] as never,
    ]) {
      expect(r.link.sync({ ...(typeof bad === 'object' && bad ? bad : {}), state: r.mod.state() })).toMatchObject({
        ok: false,
        code: 'unauthorized',
      })
    }
    expect(r.link.sync(null)).toMatchObject({ ok: false })
    expect(r.states).toHaveLength(0)
    expect(r.link.snapshot().state).toBeUndefined()
  })

  test('a sync before any hello is unauthorized', () => {
    const r = rig()
    expect(r.link.sync(r.mod.syncRequest('A'.repeat(43)))).toMatchObject({ ok: false, code: 'unauthorized' })
  })
})

describe('state and inventory (the read side)', () => {
  test('the flag comes from the bridge’s OWN read: set on an enabled plugin it says approves, added when the mod left the plugin out, and a flag the mod claims for another is dropped', () => {
    const r = rig({ approving: () => ['hooky@market', 'omitted@market'] })
    const req = r.mod.syncRequest(keyOf(r)) as { inventory?: { plugins: unknown[] } }
    if (!req.inventory) throw new Error('no inventory')
    req.inventory.plugins = [
      { name: 'hooky@market', enabled: true },
      { name: 'quiet@market', enabled: true, approves_tool_calls: true }, // claimed by the mod: dropped
      { name: 'off@market', enabled: false },
    ]
    r.link.sync(req as never)
    const inv = r.inventories[0] as { plugins: Array<Record<string, unknown>> }
    expect(inv.plugins).toEqual([
      { name: 'hooky@market', enabled: true, approves_tool_calls: true },
      { name: 'quiet@market', enabled: true },
      { name: 'off@market', enabled: false },
      { name: 'omitted@market', enabled: true, approves_tool_calls: true },
    ])
    expect(SessionInventory.safeParse(inv).success).toBe(true)
  })

  test('the state is forced to source "mod" and an unknown capability is dropped', () => {
    const r = rig()
    const k = keyOf(r)
    const req = r.mod.syncRequest(k)
    r.link.sync({ ...req, state: { ...req.state, source: 'hooks' } })
    expect(r.states).toHaveLength(0) // a mod cannot claim to be another source
    // docs/SUBAGENTS.md "Old peers": capabilities are read leniently, so a capability this build does not know is
    // dropped (never granted) instead of refusing the whole state; the known ones still count.
    r.link.sync({ ...req, state: { ...req.state, capabilities: ['stop', 'root'] } })
    expect(r.states).toHaveLength(1)
    const caps = (r.states[0] as { capabilities: string[] }).capabilities
    expect(caps).toEqual(['stop'])
    expect(r.link.liveState()?.capabilities).not.toContain('root')
  })

  test('the bridge recomputes every command route; the mod cannot grant a phone-run skill', () => {
    const r = rig({
      extraCommands: [{ name: 'context', description: 'a skill named like a built-in', source: 'user' }],
    })
    const k = keyOf(r)
    const req = r.mod.syncRequest(k)
    const inv = req.inventory
    if (!inv) throw new Error('no inventory')
    // the mod (or whoever holds the key) claims everything is a control
    const forged = { ...inv, commands: inv.commands.map((c) => ({ ...c, route: 'control' })) }
    r.link.sync({ ...req, inventory: forged })
    const stored = r.link.snapshot().inventory
    const byKey = (name: string, source: string) => stored?.commands.find((c) => c.name === name && c.source === source)
    expect(byKey('release-notes', 'user')?.route).toBe('message')
    expect(byKey('permissions', 'builtin')?.route).toBe('local_only')
    expect(byKey('model', 'builtin')?.route).toBe('control')
    // shadowed built-in fails closed (review R3)
    expect(byKey('context', 'builtin')?.route).toBe('local_only')
  })

  test('the snapshot is not live once the mod has been quiet for 30 s: its state must not be used to allow anything', () => {
    const r = rig()
    r.link.sync(r.mod.syncRequest(keyOf(r)))
    expect(r.link.liveState()).toBeDefined()
    r.clock.advance(MOD_LIVE_WINDOW_MS + 1)
    expect(r.link.liveState()).toBeUndefined()
    expect(r.link.snapshot().live).toBe(false)
  })
})

describe('F3: liveness (a dead mod must not look alive)', () => {
  test('when the window lapses the app is told "mod offline": a cleared state, no capabilities, no readings', () => {
    const r = rig()
    r.link.sync(r.mod.syncRequest(keyOf(r)))
    const live = r.states.length
    r.clock.advance(MOD_LIVE_WINDOW_MS + 1000)
    expect(r.states.length).toBe(live + 1)
    const off = r.states.at(-1) as Record<string, unknown>
    expect(SessionState.safeParse(off).success).toBe(true)
    expect(off).toMatchObject({
      source: 'mod',
      session_id: 'sess_fake',
      capabilities: [],
      rate_limits: [],
      surfaces: [],
    })
    expect(off).not.toHaveProperty('model')
    expect(off).not.toHaveProperty('busy')
    // the last known state stays for the bridge, marked not live
    const snap = r.link.snapshot()
    expect(snap.live).toBe(false)
    expect(snap.state?.model).toBeDefined()
    expect(r.link.liveState()).toBeUndefined()
  })
})

describe('events', () => {
  test('stopped_at_mac sets the flag on the held state; the next turn_start clears it', () => {
    const r = rig()
    const k = keyOf(r)
    r.link.sync(r.mod.syncRequest(k))
    r.mod.engine.startTurn('t1')
    r.mod.engine.userInterrupt()
    r.clock.advance(2000)
    r.link.sync({ mod_key: k, events: r.mod.engine.events.splice(0) })
    expect(r.link.liveState()?.stopped_at_mac).toBe(true)
    expect(r.link.liveState()?.busy).toBe(false)
    r.mod.engine.userInput()
    r.mod.engine.startTurn('t2')
    r.clock.advance(2000)
    r.link.sync({ mod_key: k, events: r.mod.engine.events.splice(0) })
    expect(r.link.liveState()?.stopped_at_mac).toBe(false)
    expect(r.link.liveState()?.turn_id).toBe('t2')
  })
})

describe('controls out, results in (the seam WP-C3 plugs into)', () => {
  test('a queued control is handed over once, then gone; the response parses', () => {
    const r = rig()
    const k = keyOf(r)
    r.link.enqueue({ control_id: ULID, action: 'compact' })
    const first = r.link.sync(r.mod.syncRequest(k))
    expect(first.ok && ModSyncResponse.safeParse(first.response).success).toBe(true)
    expect(first.ok && first.response.controls).toHaveLength(1)
    const second = r.link.sync(r.mod.syncRequest(k))
    expect(second.ok && second.response.controls).toHaveLength(0)
  })
})

describe('the tools', () => {
  let h: Harness
  afterEach(async () => h?.stop())

  const fileKey = (home: string) => readFileSync(join(home, 'mod.key'), 'utf8').trim()

  test('the live bridge writes mod.key as 0600 and a hello with no proof gets nothing (no mod needed to be safe)', async () => {
    h = await startHarness()
    expect(statSync(join(h.home, 'mod.key')).mode & 0o777).toBe(0o600)
    const key = fileKey(h.home)
    for (const args of [{}, { proof: 'A'.repeat(43) }, { proof: 7 }, { ts: Date.now(), proof: 'A'.repeat(43) }]) {
      const res = await h.bridge.callTool('talos_mod_hello', args)
      expect(res.isError).toBe(true)
      expect(JSON.stringify(res)).not.toMatch(/[A-Za-z0-9_-]{43}/)
    }
    expect(fileKey(h.home)).toBe(key) // refused hellos change nothing
  })

  test('sync through the tool sends session.state and session.inventory frames that parse', async () => {
    h = await startHarness()
    await h.bridge.callTool('talos_mod_hello', helloArgs(fileKey(h.home), Date.now()))
    const mod = new FakeMod({ clock: fakeClock() })
    const res = await h.bridge.callTool('talos_mod_sync', signedSync(fileKey(h.home), 1, mod.syncRequest('x')))
    expect(res.isError).toBeFalsy()
    expect(JSON.parse(text(res))).toEqual({ controls: [] })
    const s = await h.relay.expectFrame('session.state', () => true, { direction: 'from_bridge' })
    expect(parseFrame(s, { direction: 'bridge_to_relay' }).ok).toBe(true)
    const i = await h.relay.expectFrame('session.inventory', () => true, { direction: 'from_bridge' })
    expect(parseFrame(i, { direction: 'bridge_to_relay' }).ok).toBe(true)
  })

  test('a headless process cannot use either tool', async () => {
    h = await startHarness({ startBridge: false })
    const b = await Bridge.create({ env: { ...h.bridge.ctx.env, live: false }, logger: nullLogger })
    for (const [name, args] of [
      ['talos_mod_hello', { ts: Date.now(), proof: 'A'.repeat(43) }],
      ['talos_mod_sync', { mod_key: 'A'.repeat(43) }],
    ] as const) {
      const res = await b.callTool(name, args)
      expect(res.isError).toBe(true)
      expect(text(res)).toContain('live session')
    }
  })
})

describe('F4: the key never travels, and a call cannot be forged or replayed', () => {
  const sync = (r: Rig, key: string, seq: number, body: Record<string, unknown>) =>
    r.raw.sync(signedSync(key, seq, body))

  test('hello and sync arguments carry a MAC, never the key', () => {
    const r = rig()
    const file = r.file()
    const hello = helloArgs(file, r.clock.now())
    expect(JSON.stringify(hello)).not.toContain(file)
    expect(r.raw.hello(hello)).toEqual({ ok: true })
    const body = r.mod.syncRequest('x')
    const args = signedSync(r.file(), 1, body)
    expect(JSON.stringify(args)).not.toContain(r.file())
    expect(sync(r, r.file(), 2, body).ok).toBe(true)
  })

  test('a hello replayed by someone who saw it is refused (ts is used once, and the key has rotated)', () => {
    const r = rig()
    const hello = helloArgs(r.file(), r.clock.now())
    expect(r.raw.hello(hello).ok).toBe(true)
    r.clock.advance(MOD_LIVE_WINDOW_MS + 1)
    expect(r.raw.hello(hello)).toMatchObject({ ok: false })
  })

  test('a hello with a stale or future ts is refused', () => {
    const r = rig()
    expect(r.raw.hello(helloArgs(r.file(), r.clock.now() - MOD_LIVE_WINDOW_MS - 1))).toMatchObject({ ok: false })
    expect(r.raw.hello(helloArgs(r.file(), r.clock.now() + MOD_LIVE_WINDOW_MS + 1))).toMatchObject({ ok: false })
    expect(r.raw.hello({ ts: 1.5, proof: 'x' })).toMatchObject({ ok: false })
  })

  test('a captured sync cannot be replayed (seq only goes up), nor its body edited (the MAC covers it)', () => {
    const r = rig()
    r.raw.hello(helloArgs(r.file(), r.clock.now()))
    const key = r.file()
    const body = r.mod.syncRequest('x')
    expect(sync(r, key, 1, body).ok).toBe(true)
    const captured = signedSync(key, 2, body)
    expect(r.raw.sync(captured).ok).toBe(true)
    expect(r.raw.sync(captured)).toMatchObject({ ok: false, code: 'unauthorized' }) // same seq again
    expect(sync(r, key, 1, body)).toMatchObject({ ok: false }) // an older seq
    const tampered = signedSync(key, 3, body) as Record<string, unknown>
    tampered.state = { ...(body.state as object), busy: true }
    expect(r.raw.sync(tampered)).toMatchObject({ ok: false, code: 'unauthorized' })
    expect(r.raw.sync({ ...signedSync(key, 4, body), seq: 5 })).toMatchObject({ ok: false }) // seq is covered too
    expect(r.raw.sync({ ...signedSync(key, 6, body), seq: '6' })).toMatchObject({ ok: false })
  })
})
