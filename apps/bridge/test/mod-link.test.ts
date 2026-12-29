import { describe, expect, test } from 'bun:test'
import { MOD_LIVE_WINDOW_MS } from '@talos-app/protocol'
import { type FakeClock, FakeMod, fakeClock } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { type ModEventSink, ModLink } from '../src/mod/link.ts'
import { helloArgs, signedSync, signingLink } from './mod-sign.ts'

type Rig = {
  clock: FakeClock
  link: ModLink
  /** The unwrapped link: calls go in exactly as given. */
  raw: ModLink
  mod: FakeMod
  /** The key file's contents: what the real mod reads with $.fs. */
  file: () => string
}

function rig(opts: { extraCommands?: Array<{ name: string; description: string; source: string }> } = {}): Rig {
  const clock = fakeClock()
  let secret = ''
  const raw = new ModLink({
    clock,
    log: nullLogger,
    sink: { state() {}, inventory() {} },
    approvingPlugins: () => [],
    keys: {
      read: () => secret,
      write: (k) => {
        secret = k
      },
    },
  })
  const link = signingLink(raw, () => clock.now())
  const mod = new FakeMod({ clock, ...opts })
  return { clock, link, raw, mod, file: () => secret }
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
})

describe('state and inventory (the read side)', () => {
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
})

describe('F4: the key never travels, and a call cannot be forged or replayed', () => {
  const sync = (r: Rig, key: string, seq: number, body: Record<string, unknown>) =>
    r.raw.sync(signedSync(key, seq, body))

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
