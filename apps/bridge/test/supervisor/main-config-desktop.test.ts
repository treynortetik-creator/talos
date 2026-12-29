import { afterEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeJsonAtomic } from '../../src/fsutil.ts'
import { readSupervisorConfig } from '../../src/supervisor/main-config.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const DEFAULT_ARGS = ['--dangerously-load-development-channels', 'server:talos-app']

function setup(desktopBody: object) {
  const home = mkdtempSync(join(tmpdir(), 'talos-maincfg-'))
  roots.push(home)
  const agent = join(home, 'agent')
  mkdirSync(agent)
  writeJsonAtomic(join(home, 'supervisor.json'), { agent_dir: agent, main: { runtime: 'sdk' } })
  const desktop = join(home, 'desktop.json')
  writeJsonAtomic(desktop, desktopBody)
  return { home, agent, desktop }
}

it('malformed desktop arguments cannot change permissions or expose their values', () => {
  const w = setup({ args: ['--permission-mode', 'private-value', 7] })
  const warnings: string[] = []
  const cfg = readSupervisorConfig(w.home, w.home, w.desktop, (m) => warnings.push(m))
  expect(cfg).toHaveProperty('args', DEFAULT_ARGS)
  expect(warnings.length).toBeGreaterThan(0)
  expect(warnings.join()).not.toContain('private-value')
})

it("the app's switch decides whether a stopped agent comes back; where the app says nothing, supervisor.json does", () => {
  for (const [app, restarts] of [
    [{ auto_restart: true }, true],
    [{}, false],
  ] as const) {
    const w = setup(app)
    writeJsonAtomic(join(w.home, 'supervisor.json'), { agent_dir: w.agent, auto_restart: false })
    expect(readSupervisorConfig(w.home, w.home, w.desktop)).toHaveProperty('autoRestart', restarts)
  }
})
