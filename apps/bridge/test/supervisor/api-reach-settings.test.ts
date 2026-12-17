import { afterEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { settingsEnvReader } from '../../src/supervisor/api-reach-settings.ts'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
const put = (file: string, value: unknown) => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
}
const world = () => {
  const root = mkdtempSync(join(tmpdir(), 'talos-reach-'))
  roots.push(root)
  const config = join(root, 'config')
  const cwd = join(root, 'agent')
  mkdirSync(cwd, { recursive: true })
  const managed = join(root, 'managed', 'managed-settings.json')
  const plists: string[] = []
  const read = (over: Partial<Parameters<typeof settingsEnvReader>[0]> = {}) =>
    settingsEnvReader({
      env: { CLAUDE_CONFIG_DIR: config },
      cwd,
      sources: ['user', 'project', 'local'],
      flagJSON: null,
      managedPaths: [managed],
      username: 'tester',
      exists: (f: string) => plists.includes(f),
      ...over,
    })()
  return { config, cwd, managed, read, plists }
}
const proxy = (n: string) => ({ env: { HTTPS_PROXY: `http://${n}.example.test:1` } })

it('reads the env block of the user settings, and nothing when no file exists', () => {
  const w = world()
  expect(w.read()).toEqual({})
  put(join(w.config, 'settings.json'), { ...proxy('user'), theme: 'dark' })
  expect(w.read()).toEqual({ HTTPS_PROXY: 'http://user.example.test:1' })
})

it('applies the sources in Claude Code order: user, project, local, flag settings, then managed, later wins', () => {
  const w = world()
  put(join(w.config, 'settings.json'), proxy('user'))
  expect(w.read()?.HTTPS_PROXY).toContain('user.')
  put(join(w.cwd, '.claude', 'settings.json'), proxy('project'))
  expect(w.read()?.HTTPS_PROXY).toContain('project.')
  put(join(w.cwd, '.claude', 'settings.local.json'), proxy('local'))
  expect(w.read()?.HTTPS_PROXY).toContain('local.')
  expect(w.read({ flagJSON: JSON.stringify(proxy('flag')) })?.HTTPS_PROXY).toContain('flag.')
  put(w.managed, proxy('managed'))
  expect(w.read({ flagJSON: JSON.stringify(proxy('flag')) })?.HTTPS_PROXY).toContain('managed.')
  put(join(w.managed, '..', 'managed-settings.d', '10-extra.json'), proxy('dropin'))
  expect(w.read()?.HTTPS_PROXY).toContain('dropin.')
})

it('leaves out a source Main does not load', () => {
  const w = world()
  put(join(w.config, 'settings.json'), proxy('user'))
  expect(w.read({ sources: ['project'] })).toEqual({})
})

it('carries only the names that decide the route', () => {
  const w = world()
  put(join(w.config, 'settings.json'), {
    env: {
      NO_PROXY: 'a.example.test',
      ALL_PROXY: 'socks5://p.example.test:1',
      EDITOR: 'vi',
      ANTHROPIC_BASE_URL: 'https://g.example.test',
    },
  })
  expect(w.read()).toEqual({
    NO_PROXY: 'a.example.test',
    ALL_PROXY: 'socks5://p.example.test:1',
    ANTHROPIC_BASE_URL: 'https://g.example.test',
  })
})

it('cannot be judged (undefined) when any source is unreadable, not an object, or has a bad env block', () => {
  for (const bad of ['{ not json', '[]', '{"env": 5}', '{"env": []}']) {
    const w = world()
    put(join(w.config, 'settings.json'), bad)
    expect(w.read()).toBeUndefined()
  }
  const w = world()
  put(join(w.cwd, '.claude', 'settings.local.json'), '{ nope')
  expect(w.read()).toBeUndefined()
  const m = world()
  put(m.managed, '{ nope')
  expect(m.read()).toBeUndefined()
  expect(world().read({ flagJSON: '{ nope' })).toBeUndefined()
})

const DEVICE = '/Library/Managed Preferences/com.anthropic.claudecode.plist'
const USER = '/Library/Managed Preferences/tester/com.anthropic.claudecode.plist'

it('cannot be judged when a managed source it does not read exists: an MDM plist or the server-managed settings', () => {
  const w = world()
  expect(w.read()).toEqual({})
  for (const file of [DEVICE, USER, 'remote']) {
    const x = world()
    x.plists.push(file === 'remote' ? join(x.config, 'remote-settings.json') : file)
    expect(x.read()).toBeUndefined()
  }
})

it('cannot be judged when a managed document names a policy helper', () => {
  for (const key of ['policyHelper', 'policyHelpers']) {
    const a = world()
    put(a.managed, { [key]: { command: 'x' } })
    expect(a.read()).toBeUndefined()
    const b = world()
    put(join(b.managed, '..', 'managed-settings.d', '10-x.json'), { [key]: [] })
    expect(b.read()).toBeUndefined()
  }
  // a helper key in the owner's own settings is not a managed source
  const c = world()
  put(join(c.config, 'settings.json'), { policyHelper: 'x' })
  expect(c.read()).toEqual({})
})
