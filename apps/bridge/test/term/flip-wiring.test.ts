// Terminal on demand on the real config file (term/wiring.ts terminalFlip): the one field `runtime` is written through ConfigFile.update, nothing
// else in the thread changes, and the file the supervisor reads says `cli` and then `sdk` again.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock, loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../../src/config-file.ts'
import type { BridgeContext } from '../../src/context.ts'
import { typeCommand } from '../../src/session/typed-command.ts'
import { terminalFlip } from '../../src/term/wiring.ts'
import { testTempDir } from '../temp-dirs.ts'

function rig() {
  const home = realpathSync(testTempDir('flipw-'))
  const talosHome = join(home, '.talos-app')
  mkdirSync(talosHome)
  mkdirSync(join(home, 'Projects', 'trip'), { recursive: true })
  const path = join(talosHome, 'config.json')
  writeFileSync(path, JSON.stringify(loadExampleConfig('default')))
  const config = new ConfigFile(path, { roots: { home, talosHome }, macApp: () => false })
  const trip = { id: 'trip', name: 'Trip', kind: 'fixed', created_at: '2026-10-28T00:00:00.000Z' }
  const r = config.applyPatch(0, {
    threads: [
      ...config.config.threads,
      { ...trip, session: 'dedicated', runtime: 'sdk', session_opts: { cwd: join(home, 'Projects', 'trip') } },
    ],
    dedicated: { enabled: true },
  })
  if (!r.ok) throw new Error(r.message)
  const ctx = {
    config,
    paths: { home: talosHome },
    clock: fakeClock(),
    log: { info: () => {}, warn: () => {} },
    transport: { sendDurable: async () => {} }, // the config.sync after each write (hunt-terminal-flip-sync.test.ts checks it)
  } as unknown as BridgeContext
  const onDisk = () => JSON.parse(readFileSync(path, 'utf8')).threads.find((t: { id: string }) => t.id === 'trip')
  return { ctx, talosHome, onDisk }
}

describe('terminalFlip on the real config', () => {
  test('open and return keep the folder and the model typed in the SDK thread', async () => {
    const x = rig()
    const f = terminalFlip(x.ctx, x.talosHome)
    expect(x.onDisk().runtime).toBe('sdk')
    const cmd = { thread_id: 'trip', source: 'builtin' as const, command: 'model', args: 'sonnet' }
    expect((await typeCommand(x.ctx, cmd)).result.ok).toBe(true)
    expect(f.open('trip')).toBe('flipped')
    const t = x.onDisk()
    expect(t.runtime).toBe('cli')
    expect(t.session).toBe('dedicated')
    expect(t.session_opts.cwd).toContain('trip')
    f.released('trip')
    expect(x.onDisk()).toMatchObject({ runtime: 'sdk', session_opts: { model: 'sonnet', cwd: t.session_opts.cwd } })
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
})
