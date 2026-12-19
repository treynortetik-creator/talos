import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bridgeChildEnv } from '@talos-app/testkit'

const CLI = join(import.meta.dir, '..', '..', 'src', 'cli.ts')

test('install-mcp with a relative TALOS_APP_HOME writes the home the installer used, as an absolute path', () => {
  const root = mkdtempSync(join(tmpdir(), 'relhome-'))
  const where = join(root, 'where-i-ran-install')
  const agent = join(root, 'agent')
  mkdirSync(where)
  mkdirSync(agent)
  const args = ['bun', '--no-env-file', 'run', CLI, 'install-mcp', '--agent-dir', agent]
  const child = bridgeChildEnv(args, { HOME: root, TALOS_APP_HOME: 'talos-home' })
  let r: ReturnType<typeof Bun.spawnSync>
  try {
    r = Bun.spawnSync(args, { cwd: where, env: child.env })
  } finally {
    child.cleanup()
  }
  expect(r.exitCode).toBe(0)
  const home = JSON.parse(readFileSync(join(agent, '.mcp.json'), 'utf8')).mcpServers['talos-app'].env.TALOS_APP_HOME
  // the installer resolves against its working folder, which the OS gives as the real path: on a Mac the temp folder
  // /var/folders/... is a link to /private/var/folders/..., so compare with the real path of the folder it ran in (#2055)
  expect(home).toBe(join(realpathSync(where), 'talos-home'))
})
