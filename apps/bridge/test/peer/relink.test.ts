// The plain re-link words: `peer list` under a peer whose secret is missing, and the doctor's `linked agents` row.
import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { SecretStore } from '@talos-app/protocol'
import { runCli } from '../../src/cli.ts'
import { ConfigFile } from '../../src/config-file.ts'
import { PEER_SECRET_SERVICE, peerSecretAccount } from '../../src/peer/records.ts'
import { linkedAgentsCheck, relinkLine } from '../../src/peer/relink.ts'
import { ACCOUNT_HOME_TEST } from '../../src/talos.ts'
import { type Harness, startHarness } from '../helpers.ts'
import { FAKE_SECRET, memorySecrets } from './helpers.ts'

const made: string[] = []
let h: Harness | undefined
const wasAccount = ACCOUNT_HOME_TEST.home
afterEach(async () => {
  await h?.stop()
  h = undefined
  ACCOUNT_HOME_TEST.home = wasAccount
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const URL_OF = (n: string) => `https://${n}-inbox.example.com/hook/peer/cn_fakefakefakefakefake0`
const setPeers = (home: string, names: string[]) =>
  new ConfigFile(join(home, 'config.json')).update((c) => ({
    ...c,
    peers: names.map((name) => ({ name, url: URL_OF(name), daily_cap: 50 })),
  }))
const envOf = (home: string) => ({ home }) as never

async function cli(argv: string[], secrets: SecretStore) {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(
    argv,
    {
      isTerminal: true,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      prompt: async () => '',
      readSecret: async () => '',
      sleep: async () => {},
      now: () => Date.now(),
    },
    { TALOS_APP_HOME: (h as Harness).home, TALOS_APP_RELAY_URL: (h as Harness).relay.httpUrl },
    { peer: { secrets } },
  )
  return { code, out: out.join('\n'), err: err.join('\n') }
}

describe('peer list', () => {
  test('a configured peer with no secret gets the line under its row; with a secret, none', async () => {
    h = await startHarness({ startBridge: false, cliStub: true })
    const secrets = memorySecrets()
    setPeers(h.home, ['atlas'])
    const none = await cli(['peer', 'list'], secrets)
    expect(none.code, none.err).toBe(0)
    const lines = none.out.split('\n')
    const at = lines.findIndex((l) => l.startsWith('atlas') && l.includes('secret no'))
    expect(at).toBeGreaterThanOrEqual(0)
    expect(lines[at + 1]?.trim()).toBe(relinkLine('atlas'))
    secrets.data.set(`${PEER_SECRET_SERVICE}\u0000${peerSecretAccount('atlas')}`, FAKE_SECRET)
    const have = await cli(['peer', 'list'], secrets)
    expect(have.out).toContain('secret yes')
    expect(have.out).not.toContain('re-linking')
    expect(have.out).not.toContain(FAKE_SECRET)
  })
})

describe('doctor: linked agents', () => {
  // a home with a real config.json: the harness makes one
  const home = async () => {
    h = await startHarness({ startBridge: false, cliStub: true })
    return h.home
  }
  const put = (s: ReturnType<typeof memorySecrets>, n: string) =>
    s.data.set(`${PEER_SECRET_SERVICE}\u0000${peerSecretAccount(n)}`, FAKE_SECRET)

  test('missing ones: warn, one line each, no secret anywhere', async () => {
    const d = await home()
    setPeers(d, ['atlas', 'work', 'zed'])
    const s = memorySecrets()
    put(s, 'work')
    const c = await linkedAgentsCheck(envOf(d), { secrets: s })
    expect(c?.level).toBe('warn')
    expect(c?.detail).toBe(`${relinkLine('atlas')} ${relinkLine('zed')}`)
    expect(JSON.stringify(c)).not.toContain(FAKE_SECRET)
  })
})
