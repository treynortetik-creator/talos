import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { runCli } from '../src/cli.ts'
import { paths } from '../src/config.ts'
import { tempHome } from './helpers.ts'

const DEAD_RELAY = 'http://127.0.0.1:9'

test('rotate --help does not start a key rotation', async () => {
  const home = join(tempHome(), 'app')
  const io = { out() {}, err() {}, prompt: async () => 'n', sleep: async () => {}, now: () => Date.now() }
  const env = { TALOS_APP_HOME: home }
  expect(await runCli(['init', '--relay-url', DEAD_RELAY], io, env)).toBe(0)
  // exit 0: a rotation that went on would stop at the dead relay's descriptor with exit 1
  expect(await runCli(['rotate', '--help'], io, env)).toBe(0)
  expect(existsSync(`${paths(home).bridgeKey}.next`)).toBe(false)
})
