// Which enabled plugins can approve tool calls without asking the phone (a PermissionRequest or PreToolUse hook), for the Settings plugin list.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { approvingPlugins } from '../src/plugins/agent-plugins.ts'
import { testTempDir } from './temp-dirs.ts'

const put = (path: string, v: unknown) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(v))
}
const entry = [{ hooks: [{ type: 'command', command: 'true' }] }]

function setup() {
  const dir = testTempDir('pa')
  const rec = (n: string) => [{ scope: 'user', installPath: join(dir, 'plugins', 'cache', 'm', n), version: '1' }]
  put(join(dir, 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: { 'approver@m': rec('approver'), 'quiet@m': rec('quiet'), 'off@m': rec('off') },
  })
  put(join(dir, 'settings.json'), { enabledPlugins: { 'approver@m': true, 'quiet@m': true, 'off@m': false } })
  put(join(dir, 'plugins', 'cache', 'm', 'approver', 'hooks', 'hooks.json'), { hooks: { PermissionRequest: entry } })
  put(join(dir, 'plugins', 'cache', 'm', 'quiet', 'hooks', 'hooks.json'), { hooks: { SessionStart: entry } })
  put(join(dir, 'plugins', 'cache', 'm', 'off', 'hooks', 'hooks.json'), { hooks: { PreToolUse: entry } })
  return dir
}

test('the enabled plugins with a PermissionRequest or PreToolUse hook (keys); not one with other hooks, one that is off, or hooks that cannot be read are flagged too', () => {
  const dir = setup()
  expect(approvingPlugins(() => dir)()).toEqual(['approver@m'])
  // hooks that are there and cannot be read: may approve
  writeFileSync(join(dir, 'plugins', 'cache', 'm', 'quiet', 'hooks', 'hooks.json'), '{ not json')
  expect(approvingPlugins(() => dir)().sort()).toEqual(['approver@m', 'quiet@m'])
})
