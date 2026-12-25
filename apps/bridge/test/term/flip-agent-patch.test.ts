// While a terminal view holds an SDK thread on the CLI, the agent changes a thread (a rename, a new one, an archive, a plugin). Its
// patch carries every thread whole, `runtime` included, which is not the owner choosing a runtime: closing the view gives the thread back.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentConfigPatch } from '@talos-app/protocol'
import { fakeClock, loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../../src/config-file.ts'
import type { BridgeContext } from '../../src/context.ts'
import { terminalFlip } from '../../src/term/wiring.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function openTerminal() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'flipa-')))
  dirs.push(home)
  const talosHome = join(home, '.talos-app')
  mkdirSync(talosHome)
  const path = join(talosHome, 'config.json')
  writeFileSync(path, JSON.stringify(loadExampleConfig('default')))
  const config = new ConfigFile(path, { roots: { home, talosHome }, macApp: () => false })
  const thread = (id: string, name: string, order: number) => {
    mkdirSync(join(home, id))
    return {
      id,
      name,
      kind: 'agent',
      order,
      notify: 'all',
      archived: false,
      created_at: '2026-10-28T00:00:00.000Z',
      session: 'dedicated',
      runtime: 'sdk',
      session_opts: { cwd: join(home, id) },
    }
  }
  const made = config.applyPatch(0, {
    threads: [...config.config.threads, thread('trip', 'Trip', 5), thread('garden', 'Garden', 6)],
    dedicated: { enabled: true },
  })
  if (!made.ok) throw new Error(made.message)
  const clock = fakeClock()
  const ctx = {
    config,
    clock,
    log: { info: () => undefined, warn: () => undefined },
    transport: { sendDurable: async () => undefined }, // the config.sync after each write of the flip
  } as unknown as BridgeContext
  const flip = terminalFlip(ctx, talosHome)
  expect(flip.open('trip')).toBe('flipped')
  const runtime = (id = 'trip') =>
    JSON.parse(readFileSync(path, 'utf8')).threads.find((t: { id: string }) => t.id === id).runtime
  expect(runtime()).toBe('cli')
  const agent = (change: { path: string; new: unknown }) => {
    const patch = agentConfigPatch([change as Parameters<typeof agentConfigPatch>[0][number]], config.config)
    expect(config.applyPatch(config.config.rev, patch, clock.now(), { agent: true })).toMatchObject({ ok: true })
  }
  return { config, clock, flip, runtime, agent }
}

describe('an agent change while a terminal is open on an SDK thread', () => {
  for (const [what, change] of [
    ['makes a new thread', { path: 'threads.errands', new: { name: 'Errands' } }],
    ['renames the thread itself', { path: 'threads.trip.name', new: 'Trip to Rome' }],
  ] as const)
    test(`the agent ${what}: closing the terminal still returns the thread to the SDK`, () => {
      const x = openTerminal()
      x.agent(change)
      x.flip.released('trip')
      expect(x.runtime()).toBe('sdk')
      expect(x.runtime('garden')).toBe('sdk')
    })
})
