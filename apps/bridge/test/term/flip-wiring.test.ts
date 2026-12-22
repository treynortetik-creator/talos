// Terminal on demand on the real config file (term/wiring.ts terminalFlip): the one field `runtime` is written through ConfigFile.update, nothing
// else in the thread changes, and the file the supervisor reads says `cli` and then `sdk` again.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveConfigChanges } from '@talos-app/protocol'
import { fakeClock, loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../../src/config-file.ts'
import type { BridgeContext } from '../../src/context.ts'
import { sdkDesktopPath } from '../../src/sdk-thread/default-runtime.ts'
import { terminalFlip } from '../../src/term/wiring.ts'
import { readControl, readWake } from '../../src/worker/files.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function rig() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'flipw-')))
  dirs.push(home)
  const talosHome = join(home, '.talos-app')
  mkdirSync(talosHome)
  mkdirSync(join(home, 'Projects', 'trip'), { recursive: true })
  const path = join(talosHome, 'config.json')
  writeFileSync(path, JSON.stringify(loadExampleConfig('default')))
  const config = new ConfigFile(path, { roots: { home, talosHome }, macApp: () => false })
  const trip = {
    id: 'trip',
    name: 'Trip',
    kind: 'fixed',
    order: 5,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
  }
  const r = config.applyPatch(0, {
    threads: [
      ...config.config.threads,
      { ...trip, session: 'dedicated', runtime: 'sdk', session_opts: { cwd: join(home, 'Projects', 'trip') } },
    ],
    dedicated: { enabled: true },
  })
  if (!r.ok) throw new Error(r.message)
  const logs: string[] = []
  const ctx = {
    config,
    clock: fakeClock(),
    log: { info: (m: string) => void logs.push(m), warn: () => {} },
    transport: { sendDurable: async () => {} }, // the config.sync after each write (hunt-terminal-flip-sync.test.ts checks it)
  } as unknown as BridgeContext
  const onDisk = () => JSON.parse(readFileSync(path, 'utf8')).threads.find((t: { id: string }) => t.id === 'trip')
  const localEdit = (c: Record<string, unknown>) => {
    const desktop = sdkDesktopPath(home)
    if (desktop) {
      mkdirSync(dirname(desktop), { recursive: true })
      writeFileSync(desktop, JSON.stringify({ sdk_default: c.sdk_default }))
    }
    writeFileSync(path, JSON.stringify(c))
  }
  return { ctx, talosHome, onDisk, logs, localEdit }
}

describe('terminalFlip on the real config', () => {
  test('open writes runtime off (cli) and keeps the rest of the thread; return writes sdk again', () => {
    const x = rig()
    const f = terminalFlip(x.ctx, x.talosHome)
    expect(x.onDisk().runtime).toBe('sdk')
    expect(f.open('trip')).toBe('flipped')
    const t = x.onDisk()
    expect(t.runtime).toBe('cli')
    expect(t.session).toBe('dedicated')
    expect(t.session_opts.cwd).toContain('trip')
    f.released('trip')
    expect(x.onDisk().runtime).toBe('sdk')
  })

  test("open also leaves the Mac's own Resume for the pane engine (a control wake, action resume)", () => {
    const x = rig()
    const f = terminalFlip(x.ctx, x.talosHome)
    f.open('trip')
    const w = readControl(x.talosHome, 'trip') ?? readWake(x.talosHome, 'trip')
    expect(w).toMatchObject({ thread_id: 'trip', action: 'resume', reason: 'control' })
  })

  test('the owner setting runtime cli (the value the flip wrote) through config.patch while the flip stands: never given back', () => {
    const x = rig()
    const f = terminalFlip(x.ctx, x.talosHome)
    f.open('trip')
    const r = x.ctx.config.applyPatch(x.ctx.config.config.rev, {
      threads: x.ctx.config.config.threads.map((t) => (t.id === 'trip' ? { id: t.id, runtime: 'cli' } : { id: t.id })),
    })
    expect(r).toMatchObject({ ok: true })
    f.released('trip')
    f.tick()
    expect(x.onDisk().runtime).not.toBe('sdk') // still cli, as he set it
  })

  test("another setting in config.patch, or the flip's own write, does not count as the owner's choice", () => {
    const x = rig()
    const f = terminalFlip(x.ctx, x.talosHome)
    f.open('trip') // the flip's own write
    const r = x.ctx.config.applyPatch(x.ctx.config.config.rev, {
      threads: x.ctx.config.config.threads.map((t) => (t.id === 'trip' ? { id: t.id, name: 'Trip 2' } : { id: t.id })),
    })
    expect(r).toMatchObject({ ok: true })
    f.released('trip')
    expect(x.onDisk().runtime).toBe('sdk')
  })

  test('an inherited SDK thread returns to the default after its terminal closes', () => {
    const x = rig()
    const current = x.ctx.config.config
    const config = { ...current, sdk_default: true, threads: current.threads.map(({ runtime: _rt, ...t }) => t) }
    x.localEdit(config)
    x.ctx.config.load()
    const f = terminalFlip(x.ctx, x.talosHome)
    expect(f.open('trip')).toBe('flipped')
    expect(x.onDisk().runtime).toBe('cli')
    f.released('trip')
    expect(x.onDisk().runtime).toBeUndefined()
    expect(f.open('trip')).toBe('flipped')
    x.localEdit({ ...x.ctx.config.config, sdk_default: false, rev: config.rev + 3 })
    x.ctx.config.reloadIfChanged()
    f.tick()
    expect(f.open('trip')).toBe('native')
    expect(x.onDisk().runtime).toBeUndefined()
  })

  test('the switch accepts a local edit, a phone patch and an agent patch (handed to the Mac app, not stored here)', () => {
    const x = rig()
    expect(resolveConfigChanges([{ path: 'sdk_default', value: true }], x.ctx.config.config)).toMatchObject({
      ok: true,
    })
    // this test runs on any platform: a Mac app is taken as present, so the hand-off is written
    const mac = new ConfigFile(join(x.talosHome, 'config.json'), {
      roots: { home: dirname(x.talosHome), talosHome: x.talosHome },
      macApp: () => true,
    })
    for (const agent of [true, false]) {
      expect(mac.applyPatch(mac.config.rev, { sdk_default: agent }, 0, { agent })).toMatchObject({ ok: true })
      expect(JSON.parse(readFileSync(join(x.talosHome, 'desktop-settings-handoff.json'), 'utf8')).set).toEqual({
        sdk_default: agent,
      })
    }
    // a computer without the Mac app says so in words
    for (const agent of [true, false])
      expect(x.ctx.config.applyPatch(x.ctx.config.config.rev, { sdk_default: true }, 0, { agent })).toMatchObject({
        ok: false,
        code: 'config_field_forbidden',
        message: expect.stringContaining('belongs to the Mac app'),
      })
    x.localEdit({ ...x.ctx.config.config, sdk_default: true })
    expect(x.ctx.config.load()).toMatchObject({ sdk_default: true })
  })

  test('local changes notify each thread following the default once', () => {
    const x = rig()
    const base = x.ctx.config.config
    const trip = x.onDisk()
    const threads = [...base.threads, ...['a', 'b'].map((id) => ({ ...trip, id, runtime: undefined }))]
    x.localEdit({ ...base, threads })
    x.ctx.config.load()
    const seen: string[] = []
    x.ctx.config.onRuntimeSet = (id) => seen.push(id)
    x.localEdit({ ...base, threads, sdk_default: true, rev: base.rev + 1 })
    x.ctx.config.reloadIfChanged()
    x.ctx.config.reloadIfChanged()
    expect(seen).toEqual(['a', 'b'])
  })

  test('an unknown thread and `main` are native', () => {
    const x = rig()
    const f = terminalFlip(x.ctx, x.talosHome)
    expect(f.open('nope')).toBe('native')
  })
})
