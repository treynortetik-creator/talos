import { afterEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDesktopSettings } from '../../src/app-managed.ts'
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

it('a desktop.json that is unreadable or has args that are not all text carries no permission mode, says why, and still starts Main', () => {
  for (const [body, why] of [
    ['{ not json', 'cannot be read'],
    [{ args: ['--permission-mode', 7] }, 'list of text values'],
  ] as const) {
    const w = setup(body)
    const said: string[] = []
    const cfg = readSupervisorConfig(w.home, w.home, w.desktop, (m) => said.push(m))
    expect(cfg).toHaveProperty('args', DEFAULT_ARGS)
    expect(said.join('\n')).toContain(why)
  }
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

it('a bad setting costs only that setting and warnings never repeat its value', () => {
  const id = 'aaaaaaaa-1111-4222-8333-444444444444'
  const w = setup({
    env: { TALOS_APP_HOME: false },
    agent_dir: 'relative',
    args: [false],
    main: { runtime: 'private-value' },
    auto_update: 1,
    sdk_default: true,
    session: { id, previous_ids: ['private-value', ...Array(6).fill(id)], conversation_seen: 7 },
    future_setting: 'private-value',
  })
  const warnings: string[] = []
  const settings = readDesktopSettings(w.desktop, (message) => warnings.push(message))
  expect(settings).toEqual({
    appHome: undefined,
    agentDir: undefined,
    args: undefined,
    runtime: undefined,
    autoRestart: undefined,
    autoUpdate: undefined,
    sdkDefault: true,
    session: { id, previousIds: Array(5).fill(id), conversationSeen: false },
  })
  const said = warnings.join('\n')
  for (const key of [
    'env.TALOS_APP_HOME',
    'agent_dir',
    'args',
    'main.runtime',
    'auto_update',
    'session.previous_ids',
    'session.conversation_seen',
  ])
    expect(said).toContain(key)
  expect(said).not.toContain('private-value')
  expect(said).not.toContain('future_setting')
})
