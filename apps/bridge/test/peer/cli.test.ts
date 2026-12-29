// `talos-app peer create|add|list|remove|rotate` against a fake relay (the FakeRelay's peer routes) and a key store in memory.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runCli } from '../../src/cli.ts'
import { paths } from '../../src/config.ts'
import { ConfigFile } from '../../src/config-file.ts'
import { openHistory } from '../../src/history-store.ts'
import { PeerLedger } from '../../src/peer/ledger.ts'
import { PEER_SECRET_SERVICE, PEERS_INBOUND_FILE, peerSecretAccount, readInboundPeers } from '../../src/peer/records.ts'
import { type Harness, startHarness } from '../helpers.ts'
import { FAKE_SECRET, memorySecrets } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function cli(
  argv: string[],
  o: {
    secret?: string
    terminal?: boolean
    env?: Record<string, string>
    confirm?: string
  } = {},
) {
  const out: string[] = []
  const err: string[] = []
  const secrets = (h as Harness & { secrets?: ReturnType<typeof memorySecrets> }).secrets as ReturnType<
    typeof memorySecrets
  >
  const code = await runCli(
    argv,
    {
      isTerminal: o.terminal ?? true,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      prompt: async () => o.confirm ?? '',
      readSecret: async () => o.secret ?? '',
      sleep: async () => {},
      now: () => Date.now(),
    },
    { TALOS_APP_HOME: (h as Harness).home, TALOS_APP_RELAY_URL: (h as Harness).relay.httpUrl, ...o.env },
    { peer: { secrets } },
  )
  return { code, out: out.join('\n'), err: err.join('\n') }
}

async function start() {
  h = Object.assign(await startHarness({ startBridge: false, cliStub: true }), { secrets: memorySecrets() })
  return h
}
const config = () => new ConfigFile(join((h as Harness).home, 'config.json')).load()

describe('talos-app peer', () => {
  test('remove takes away the inbox, the secret, the config entry and the local record', async () => {
    await start()
    await cli(['peer', 'create', 'work'])
    await cli(['peer', 'add', 'work', '--url', 'https://other.example.com/hook/peer/cn_x'], { secret: FAKE_SECRET })
    const r = await cli(['peer', 'remove', 'work'])
    expect(r.code, r.err).toBe(0)
    expect((h as Harness).relay.peers.rows).toHaveLength(0)
    expect(readInboundPeers((h as Harness).home)).toEqual([])
    expect(config().peers).toEqual([])
    const secrets = (h as unknown as { secrets: ReturnType<typeof memorySecrets> }).secrets
    expect(await secrets.get(PEER_SECRET_SERVICE, peerSecretAccount('work'))).toBeUndefined()
    expect(
      existsSync(join((h as Harness).home, PEERS_INBOUND_FILE))
        ? readFileSync(join((h as Harness).home, PEERS_INBOUND_FILE), 'utf8')
        : '',
    ).not.toContain('work')
  })
})

describe('fleet links (#2093)', () => {
  const OLD = 'https://relay.example.com/hook/peer/cn_old'
  const NEW = 'https://other.example.com/hook/peer/cn_new'
  const OLD_SECRET = `whsec_${Buffer.alloc(32, 3).toString('base64')}`
  const AGENTS: Array<[string, { terminal?: boolean; env?: Record<string, string> }]> = [
    ['CLAUDECODE in the environment', { env: { CLAUDECODE: '1' } }],
    ['not a terminal', { terminal: false }],
  ]

  /** A fleet link "work" at OLD with a stored secret, and a revoked mark in the ledger (a changed add would clear it). */
  async function fleetLink(fleet = true) {
    const hh = await start()
    new ConfigFile(join(hh.home, 'config.json')).update((c) => ({
      ...c,
      peers: [
        { name: 'work', url: OLD, daily_cap: 9, ...(fleet ? { fleet: true } : {}) },
        { name: 'home', url: 'https://third.example.com/hook/peer/cn_t', daily_cap: 5 },
      ],
    }))
    const secrets = (hh as unknown as { secrets: ReturnType<typeof memorySecrets> }).secrets
    await secrets.set(PEER_SECRET_SERVICE, peerSecretAccount('work'), OLD_SECRET)
    const hist = openHistory(paths(hh.home).historyDb)
    new PeerLedger(hist.db).setRevoked('work', 5)
    hist.close()
    const file = join(hh.home, 'new.secret')
    writeFileSync(file, `${FAKE_SECRET}\n`, { mode: 0o600 })
    return { hh, secrets, file }
  }
  const revoked = (home: string) => {
    const hist = openHistory(paths(home).historyDb)
    try {
      return new PeerLedger(hist.db).isRevoked('work')
    } finally {
      hist.close()
    }
  }
  const bytes = (home: string) => readFileSync(join(home, 'config.json'), 'utf8')

  test('confirming the wrong host strips fleet authority', async () => {
    const answer = 'other.example.com.evil.test'
    const { secrets } = await fleetLink()
    const r = await cli(['peer', 'add', 'work', '--url', NEW], { secret: FAKE_SECRET, confirm: answer })
    expect(r.code, r.err).toBe(0)
    expect(config().peers.find((p) => p.name === 'work')).toEqual({ name: 'work', url: NEW, daily_cap: 9 })
    expect(await secrets.get(PEER_SECRET_SERVICE, peerSecretAccount('work'))).toBe(FAKE_SECRET)
  })

  for (const [label, how] of AGENTS) {
    test(`moving a fleet link is refused when run by an agent (${label}), and nothing changes`, async () => {
      const { hh, secrets, file } = await fleetLink()
      const before = { cfg: bytes(hh.home), secrets: new Map(secrets.data) }
      const r = await cli(['peer', 'add', 'work', '--url', NEW, '--secret-file', file], {
        ...how,
      })
      expect(r.code).toBe(1)
      expect(bytes(hh.home)).toBe(before.cfg)
      expect(secrets.data).toEqual(before.secrets)
      expect(revoked(hh.home)).toBe(true)
      expect(existsSync(file)).toBe(true)
    })
  }

  for (const [label, how] of AGENTS) {
    test(`peer fleet is refused when run by an agent (${label}), and nothing is written`, async () => {
      const { hh } = await fleetLink(false)
      const before = bytes(hh.home)
      const r = await cli(['peer', 'fleet', 'work', 'on'], how)
      expect(r.code).toBe(1)
      expect(bytes(hh.home)).toBe(before)
    })
  }
})
