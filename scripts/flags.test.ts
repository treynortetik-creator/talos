// gate-reads: apps/bridge/src/*.ts apps/relay/src/*.ts apps/desktop/Sources/*.swift
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { mainHook } from '../apps/bridge/src/apps/hook-cli.ts'
import { loadEnv as loadBridgeEnv } from '../apps/bridge/src/config.ts'
import { loadEnv as loadRelayEnv } from '../apps/relay/src/env.ts'
import { checkFlags, readRegistry } from './flags-check.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'flags-'))
  dirs.push(d)
  return d
}
const expected = (d: string): unknown => (d === 'off' ? false : d === 'on' ? true : d)

describe('flags.json, the kill-switch registry', () => {
  it('flag:TALOS_APP_TTS_SERVE, flag:TALOS_APP_TTS_FREE and other bridge switches with config keys have their declared defaults', () => {
    expect(checkFlags(root)).toEqual([])
    const home = tmp()
    const env = loadBridgeEnv({ TALOS_APP_HOME: home, HOME: home, PATH: '' }) as unknown as Record<string, unknown>
    const keyed = readRegistry(root).filter((f) => f.surface === 'bridge' && f.key)
    expect(keyed.length).toBeGreaterThan(0)
    for (const f of keyed) expect(env[f.key as string], f.name).toEqual(expected(f.default))
  })

  it('every relay switch comes out at its declared default with only the required variables set', () => {
    const env = loadRelayEnv({
      NODE_ENV: 'test',
      PUBLIC_ORIGIN: 'https://relay.example.com',
      RP_ID: 'relay.example.com',
      DATA_KEY: randomBytes(32).toString('base64'),
    }) as unknown as Record<string, unknown>
    const relay = readRegistry(root).filter((f) => f.surface === 'relay')
    expect(relay.length).toBeGreaterThan(0)
    for (const f of relay) expect(env[f.key ?? f.name], f.name).toEqual(f.unset ?? expected(f.default))
  })
})

// Each legacy switch's EFFECTIVE value through its real reader, against literals read by hand from the readers as they were
// before the registry (git show 48b41d27:<file>), for the values e2e passes and the edge values: so a routing change (flag(),
// precedence) can never quietly flip one. A literal changes only with a deliberate change of meaning.
describe('legacy switches keep their meaning (pinned to the readers at 48b41d27)', () => {
  it("TALOS_APP_BRIDGE in the hook: the hook's own environment only, never bridge.env", async () => {
    const reads = async (env: Record<string, string | undefined>, file?: string) => {
      const home = tmp()
      if (file !== undefined) writeFileSync(join(home, 'bridge.env'), file)
      let read = false
      await mainHook(['post-tool-use'], {
        readStdin: async () => {
          read = true
          return ''
        },
        write: () => {},
        env: { TALOS_APP_HOME: home, ...env },
        now: () => 0,
      })
      return read // a live hook reads its input; any other returns before
    }
    expect(await reads({})).toBe(false)
    expect(await reads({ TALOS_APP_BRIDGE: '1' })).toBe(true)
    expect(await reads({ TALOS_APP_BRIDGE: 'true' })).toBe(false)
    expect(await reads({}, 'TALOS_APP_BRIDGE=1\n')).toBe(false)
  })
})
