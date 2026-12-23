// Kill switches (flags.json): every declared switch defaults off, each new one is read through one helper and named by a test of
// its off path, and a switch read anywhere in the bridge, relay or Mac app without an entry fails here.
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
  it('this repository passes the check: every switch read is registered, every entry is read where it says', () => {
    expect(checkFlags(root)).toEqual([])
  })

  it('every bridge switch with a config key comes out at its declared default with nothing set', () => {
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
  const bridge = (env: Record<string, string | undefined>, file?: string) => {
    const home = tmp()
    if (file !== undefined) writeFileSync(join(home, 'bridge.env'), file)
    return loadBridgeEnv({ TALOS_APP_HOME: home, HOME: home, PATH: '', ...env })
  }

  it('TALOS_APP_BRIDGE (live): only 1 is on; e2e passes 1', () => {
    const cases: [string | undefined, boolean][] = [
      [undefined, false],
      ['', false],
      ['0', false],
      ['1', true],
      ['true', false],
      ['on', false],
    ]
    for (const [v, live] of cases) expect(bridge({ TALOS_APP_BRIDGE: v }).live, String(v)).toBe(live)
    // the process wins over bridge.env (loadEnv's merge); an empty process value leaves the file's
    expect(bridge({ TALOS_APP_BRIDGE: '0' }, 'TALOS_APP_BRIDGE=1\n').live).toBe(false)
    expect(bridge({ TALOS_APP_BRIDGE: '' }, 'TALOS_APP_BRIDGE=1\n').live).toBe(true)
  })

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

  it('the relay switches with only the required variables: force off, proof 0, integrations allow, share on', () => {
    const env = loadRelayEnv({
      NODE_ENV: 'test',
      PUBLIC_ORIGIN: 'https://relay.example.com',
      RP_ID: 'relay.example.com',
      DATA_KEY: randomBytes(32).toString('base64'),
    })
    expect(env.BRIDGE_PUBKEY_FORCE).toBe(false)
    expect(env.DEVICE_PROOF_REQUIRED).toBe('0')
    expect(env.WORK_INTEGRATIONS).toBe('allow')
    expect(env.SHARE_ENABLED).toBe(true)
  })
})
