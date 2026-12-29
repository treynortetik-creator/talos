import { describe, expect, test } from 'bun:test'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Bridge } from '../src/bridge.ts'
import { runCli } from '../src/cli.ts'
import { loadEnv, paths } from '../src/config.ts'
import { tempHome } from './helpers.ts'

describe('mod.key', () => {
  test('a key-less headless bridge never reads or rewrites mod.key', async () => {
    const home = join(tempHome(), 'app')
    const quiet = {
      out: () => {},
      err: () => {},
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    }
    expect(await runCli(['init', '--relay-url', 'https://r.example.com'], quiet, { TALOS_APP_HOME: home })).toBe(0)
    writeFileSync(join(home, 'mod.key'), 'MODKEY-ORIGINAL\n', { mode: 0o600 })
    const before = statSync(join(home, 'mod.key')).mtimeMs
    const env = loadEnv({ TALOS_APP_HOME: home })
    const b = await Bridge.create({ env, headless: true, keyless: true })
    await b.stop()
    expect(readFileSync(paths(home).modKey, 'utf8')).toBe('MODKEY-ORIGINAL\n')
    expect(statSync(paths(home).modKey).mtimeMs).toBe(before)
  })
})

describe('what a key-less bridge holds (review F7)', () => {
  test('with a valid key on disk, a key-less headless bridge keeps no key in memory; a plain headless one does', async () => {
    const home = join(tempHome(), 'app')
    const quiet = {
      out: () => {},
      err: () => {},
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    }
    expect(await runCli(['init', '--relay-url', 'https://r.example.com'], quiet, { TALOS_APP_HOME: home })).toBe(0)
    const env = loadEnv({ TALOS_APP_HOME: home })
    const keyless = await Bridge.create({ env, headless: true, keyless: true })
    const keyed = await Bridge.create({ env, headless: true })
    try {
      expect(Reflect.get(keyless, 'keyRef')).toBeUndefined()
      expect(Reflect.get(keyed, 'keyRef')).toBeDefined() // the same file, so the first line is about `keyless`, not the file
    } finally {
      await keyless.stop()
      await keyed.stop()
    }
  })
})
