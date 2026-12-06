import { afterEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeJsonAtomic } from '../../src/fsutil.ts'
import { readSupervisorConfig } from '../../src/supervisor/cli.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const DEFAULT_ARGS = ['--dangerously-load-development-channels', 'server:talos-app']

function setup(desktopBody: string | object) {
  const home = mkdtempSync(join(tmpdir(), 'talos-maincfg-'))
  roots.push(home)
  const agent = join(home, 'agent')
  mkdirSync(agent)
  writeJsonAtomic(join(home, 'supervisor.json'), { agent_dir: agent, main: { runtime: 'sdk' } })
  const desktop = join(home, 'desktop.json')
  if (typeof desktopBody === 'string') writeFileSync(desktop, desktopBody)
  else writeJsonAtomic(desktop, desktopBody)
  return { home, agent, desktop }
}

it('an unreadable desktop.json carries no permission mode, says why, and still starts Main', () => {
  const w = setup('{ not json')
  const said: string[] = []
  const cfg = readSupervisorConfig(w.home, w.home, w.desktop, (m) => said.push(m))
  expect(cfg).not.toHaveProperty('error')
  expect(cfg).toHaveProperty('args', DEFAULT_ARGS)
  expect(said.join('\n')).toContain('unreadable')
})

it('desktop.json args that are not all strings carry no permission mode, say why, and still start Main', () => {
  const w = setup({ agent_dir: '', args: ['--permission-mode', 7] })
  writeJsonAtomic(w.desktop, { agent_dir: join(w.home, 'agent'), args: ['--permission-mode', 7] })
  const said: string[] = []
  const cfg = readSupervisorConfig(w.home, w.home, w.desktop, (m) => said.push(m))
  expect(cfg).not.toHaveProperty('error')
  expect(cfg).toHaveProperty('args', DEFAULT_ARGS)
  expect(said.join('\n')).toContain('list of strings')
})
