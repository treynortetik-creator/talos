// The preload scrubs the session's Talos and Claude variables and marks the run as a test, so a bridge test that spawns a hook
// cannot reach a live bridge (2026-11-15: a kit test run from a thread session sent real cards to the owner's phone).
import { expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { defaultHome } from '../src/config.ts'
import { passwdHome } from '../src/own-home.ts'
import { mayRun } from '../src/test-run.ts'
import { runTmp } from './run-tmp.ts'
import { testTempDir } from './temp-dirs.ts'

test('the session variables are gone and the run is marked with its temp folder', () => {
  for (const key of [
    'TALOS_APP_HOME',
    'TALOS_APP_WORKER_THREAD',
    'TALOS_APP_WORKER_NONCE',
    'TALOS_SESSION_ROLE',
    'CLAUDE_PID',
  ]) {
    expect(process.env[key]).toBeUndefined()
  }
  expect(process.env.TALOS_TEST_SANDBOX).toBe(runTmp)
})

// 2026-12-26: tests started from the main folder had no preload, and their bridge could have deleted the inboxes of real threads
test('a test file without the preload is refused; the program itself starts under NODE_ENV=test; with the preload the real places are out of reach', () => {
  const home = testTempDir('bare-')
  const repo = resolve(import.meta.dir, '../../..')
  const probe = join(home, 'probe.test.ts')
  writeFileSync(probe, `(await import(${JSON.stringify(join(repo, 'apps/bridge/src/config.ts'))})).defaultHome()\n`)
  const env = { PATH: '/usr/bin:/bin', HOME: home, NODE_ENV: 'test', TALOS_APP_CHRONOS_AUTODISCOVER: 'off' }
  const run = (...file: string[]) =>
    Bun.spawnSync([process.execPath, '--no-env-file', ...file], { cwd: repo, env, stdin: 'ignore', timeout: 20_000 })
  const bare = run(probe)
  expect([bare.exitCode, bare.stderr.toString()]).toEqual([1, expect.stringContaining('has no test setup')])
  expect(existsSync(join(home, '.config'))).toBe(false)
  expect(run('apps/bridge/src/cli.ts', 'init').exitCode).toBe(0)
  const server = run('apps/bridge/src/server.ts')
  expect([server.exitCode, server.stderr.toString()]).toEqual([0, ''])
  expect(existsSync(join(home, '.config/talos/app/bridge.log'))).toBe(true)
  // the account's own home, also where HOME names another folder
  expect([defaultHome() === join(passwdHome() ?? '', '.config/talos/app'), mayRun('/usr/bin/true')]).toEqual([
    false,
    false,
  ])
})
