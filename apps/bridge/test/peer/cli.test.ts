// `talos-app peer create|add|list|remove|rotate` against a fake relay (the FakeRelay's peer routes) and a key store in memory.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { peerInboxUrl } from '@talos-app/protocol'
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
    peer?: Record<string, unknown>
    env?: Record<string, string>
    profile?: boolean
    confirm?: string
  } = {},
) {
  const out: string[] = []
  const err: string[] = []
  const secrets = (h as Harness & { secrets?: ReturnType<typeof memorySecrets> }).secrets as ReturnType<
    typeof memorySecrets
  >
  let asked = 0
  const questions: string[] = []
  const code = await runCli(
    argv,
    {
      isTerminal: o.terminal ?? true,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      prompt: async (q: string) => {
        asked++
        questions.push(q)
        return o.confirm ?? ''
      },
      readSecret: async () => {
        asked++
        return o.secret ?? ''
      },
      sleep: async () => {},
      now: () => Date.now(),
    },
    { TALOS_APP_HOME: (h as Harness).home, TALOS_APP_RELAY_URL: (h as Harness).relay.httpUrl, ...o.env },
    { peer: { secrets, ...o.peer }, ...(o.profile ? { peerAgentProfile: true } : {}) },
  )
  return { code, out: out.join('\n'), err: err.join('\n'), asked, questions }
}

async function start() {
  h = Object.assign(await startHarness({ startBridge: false, cliStub: true }), { secrets: memorySecrets() })
  return h
}
const config = () => new ConfigFile(join((h as Harness).home, 'config.json')).load()

describe('talos-app peer', () => {
  test('create makes the inbox, prints url and secret once, and records the connection locally (0600)', async () => {
    await start()
    const r = await cli(['peer', 'create', 'work', '--cap', '20'])
    expect(r.code, r.err).toBe(0)
    expect(r.out).toMatch(/url: +https?:\/\/\S+\/hook\/peer\/cn_/)
    expect(r.out).toMatch(/secret: +whsec_/)
    expect(r.out).toContain('talos-app peer add')
    const row = (h as Harness).relay.peers.rows[0]
    expect(row?.name).toBe('work')
    expect(row?.cap).toBe(20)
    expect(readInboundPeers((h as Harness).home)).toEqual([{ name: 'work', conn_id: row?.conn_id as string }])
    expect(statSync(join((h as Harness).home, PEERS_INBOUND_FILE)).mode & 0o777).toBe(0o600)
    // the call was bridge-signed
    expect(
      (h as Harness).relay.http.some(
        (x) =>
          x.path === '/bridge/peers' && x.status === 201 && String(x.headers.authorization).startsWith('TalosBridge'),
      ),
    ).toBe(true)
    const again = await cli(['peer', 'create', 'work'])
    expect(again.code).toBe(1)
    expect(again.err).toContain('already an inbox named "work"')
    expect((await cli(['peer', 'create', 'owner'])).code).toBe(1) // a reserved name
  })

  test('add reads the secret from the terminal, never argv, and stores it and the config entry', async () => {
    await start()
    const r = await cli(['peer', 'add', 'work', '--url', 'https://relay.example.com/hook/peer/cn_abc', '--cap', '9'], {
      secret: FAKE_SECRET,
    })
    expect(r.code, r.err).toBe(0)
    expect(r.asked).toBe(1)
    expect(r.out).not.toContain(FAKE_SECRET)
    const secrets = (h as unknown as { secrets: ReturnType<typeof memorySecrets> }).secrets
    expect(await secrets.get(PEER_SECRET_SERVICE, peerSecretAccount('work'))).toBe(FAKE_SECRET)
    expect(config().peers).toEqual([{ name: 'work', url: 'https://relay.example.com/hook/peer/cn_abc', daily_cap: 9 }])
    // a secret on the command line is refused wherever it is, and nothing is written
    const argv = await cli(['peer', 'add', 'x', '--url', 'https://a.example.com/h', FAKE_SECRET])
    expect(argv.code).toBe(1)
    expect(argv.err).toContain('never goes on the command line')
    expect(
      (await cli(['peer', 'add', 'x', '--url', 'https://a.example.com/h', `--secret=${FAKE_SECRET}`])).code,
    ).not.toBe(0)
    expect(config().peers.map((p) => p.name)).toEqual(['work'])
    // not https, not a secret
    expect((await cli(['peer', 'add', 'y', '--url', 'http://a.example.com/h'], { secret: FAKE_SECRET })).code).toBe(1)
    const bad = await cli(['peer', 'add', 'y', '--url', 'https://a.example.com/h'], { secret: 'not-a-secret' })
    expect(bad.code).toBe(1)
    expect(bad.err).not.toContain('not-a-secret')
    expect(config().peers).toHaveLength(1)
  })

  test('list shows the host only, the caps, the counts and whether the secret is there', async () => {
    await start()
    await cli(['peer', 'create', 'work'])
    await cli(['peer', 'add', 'work', '--url', 'https://other.example.com/hook/peer/cn_secrettoken'], {
      secret: FAKE_SECRET,
    })
    const r = await cli(['peer', 'list'])
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain('other.example.com')
    expect(r.out).not.toContain('cn_secrettoken')
    expect(r.out).toContain('secret yes')
    expect(r.out).toContain('received today 0')
    expect(r.out).toContain('sent today 0')
    const secrets = (h as unknown as { secrets: ReturnType<typeof memorySecrets> }).secrets
    secrets.data.clear()
    expect((await cli(['peer', 'list'])).out).toContain('secret no')
  })

  test('rotate prints the new secret once and says how long the old one lives', async () => {
    await start()
    await cli(['peer', 'create', 'work'])
    const old = (h as Harness).relay.peers.rows[0]?.secrets[0]
    const r = await cli(['peer', 'rotate', 'work'])
    expect(r.code, r.err).toBe(0)
    const fresh = /secret: +(whsec_\S+)/.exec(r.out)?.[1]
    expect(fresh).toBeDefined()
    expect(fresh).not.toBe(old)
    expect(r.out).toContain('24 hours')
    expect(r.out).toContain('peer remove work')
    expect(r.out).toContain('peer create work')
    const none = await cli(['peer', 'rotate', 'nope'])
    expect(none.code).toBe(1)
  })

  test('remove takes away the inbox, the secret, the config entry and the local record; each may already be gone', async () => {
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
    // again, and with only some of it left
    expect((await cli(['peer', 'remove', 'work'])).code).toBe(0)
    await cli(['peer', 'add', 'work', '--url', 'https://other.example.com/hook/peer/cn_x'], { secret: FAKE_SECRET })
    expect((await cli(['peer', 'remove', 'work'])).code).toBe(0)
    expect(config().peers).toEqual([])
    expect(
      existsSync(join((h as Harness).home, PEERS_INBOUND_FILE))
        ? readFileSync(join((h as Harness).home, PEERS_INBOUND_FILE), 'utf8')
        : '',
    ).not.toContain('work')
  })

  test('peer create can be retried after its local record write fails', async () => {
    const hh = await start()
    const path = join(hh.home, PEERS_INBOUND_FILE)
    mkdirSync(path)
    try {
      const failed = await cli(['peer', 'create', 'work'])
      expect(failed.code).not.toBe(0)
    } finally {
      rmdirSync(path)
    }
    expect(readInboundPeers(hh.home)).toHaveLength(0)
    const retry = await cli(['peer', 'create', 'work'])
    expect(retry.code, retry.err).toBe(0)
  })

  test('peer remove --inbox-only takes the inbox away and leaves an outbound link of that name alone', async () => {
    const hh = await start()
    const made = await cli(['peer', 'create', 'work'])
    expect(made.code, made.err).toBe(0)
    const url = peerInboxUrl('https://work.example.com', 'cn_' + 'a'.repeat(22))
    new ConfigFile(join(hh.home, 'config.json')).update((c) => ({
      ...c,
      peers: [{ name: 'work', url, daily_cap: 9 }],
    }))
    const r = await cli(['peer', 'remove', 'work', '--inbox-only'])
    expect(r.code, r.err).toBe(0)
    expect(hh.relay.peers.rows.some((p) => p.name === 'work')).toBe(false)
    expect(readInboundPeers(hh.home)).toHaveLength(0)
    expect(config().peers.map((p) => p.name)).toEqual(['work'])
  })
})

describe('fleet links (#2093)', () => {
  const OLD = 'https://relay.example.com/hook/peer/cn_old'
  const NEW = 'https://other.example.com/hook/peer/cn_new'
  const OLD_SECRET = `whsec_${Buffer.alloc(32, 3).toString('base64')}`
  const AGENTS: Array<[string, { terminal?: boolean; profile?: boolean; env?: Record<string, string> }]> = [
    ['the agent profile', { profile: true }],
    ['CLAUDECODE in the environment', { env: { CLAUDECODE: '1' } }],
    ['TALOS_APP_WORKER_NONCE in the environment', { env: { TALOS_APP_WORKER_NONCE: 'n1' } }],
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

  test('an owner at a terminal who moves a fleet link types the new host, keeps the mark and is told', async () => {
    const { secrets } = await fleetLink()
    const r = await cli(['peer', 'add', 'work', '--url', NEW], { secret: FAKE_SECRET, confirm: 'other.example.com' })
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain(
      'work is a fleet link. It will send to other.example.com from now on (it sent to relay.example.com).',
    )
    expect(r.questions).toEqual([
      'Keep it a fleet link? Type the new host to keep the mark, or press Enter to move it without: ',
    ])
    expect(config().peers.find((p) => p.name === 'work')).toEqual({ name: 'work', url: NEW, daily_cap: 9, fleet: true })
    expect(r.out).toContain(
      'kept the fleet mark on work (it now sends to https://other.example.com/hook/peer/cn_new); run talos-app peer fleet work off to drop it',
    )
    expect(await secrets.get(PEER_SECRET_SERVICE, peerSecretAccount('work'))).toBe(FAKE_SECRET)
  })

  for (const answer of ['', 'yes', 'y', 'relay.example.com', 'OTHER.example.com.evil.test', 'other.example.com:444']) {
    test(`a wrong answer (${JSON.stringify(answer)}) still moves the link, without the mark, and says so`, async () => {
      const { secrets } = await fleetLink()
      const r = await cli(['peer', 'add', 'work', '--url', NEW], { secret: FAKE_SECRET, confirm: answer })
      expect(r.code, r.err).toBe(0)
      expect(r.questions).toHaveLength(1)
      expect(config().peers.find((p) => p.name === 'work')).toEqual({ name: 'work', url: NEW, daily_cap: 9 })
      expect(r.out).toContain(
        'work now sends to other.example.com; it is no longer a fleet link. Mark it again with talos-app peer fleet work on',
      )
      expect(r.out).not.toContain('kept the fleet mark')
      expect(await secrets.get(PEER_SECRET_SERVICE, peerSecretAccount('work'))).toBe(FAKE_SECRET)
    })
  }

  test('Enter moves a fleet link and reads and deletes its secret file', async () => {
    const { hh, file } = await fleetLink()
    const seen = new ConfigFile(join(hh.home, 'config.json')).load().peers.find((p) => p.name === 'work')
    expect(seen?.fleet).toBe(true)
    const r = await cli(['peer', 'add', 'work', '--url', NEW, '--secret-file', file], { confirm: '' })
    expect(r.code, r.err).toBe(0)
    expect(existsSync(file)).toBe(false)
    expect('fleet' in (config().peers.find((p) => p.name === 'work') as object)).toBe(false)
  })

  for (const [label, how] of AGENTS) {
    test(`moving a fleet link is refused when run by an agent (${label}), and nothing changes`, async () => {
      const { hh, secrets, file } = await fleetLink()
      const before = { cfg: bytes(hh.home), secrets: new Map(secrets.data) }
      const r = await cli(['peer', 'add', 'work', '--url', NEW, '--secret-file', file], {
        ...how,
      })
      expect(r.code).toBe(1)
      expect(r.questions).toEqual([])
      expect(r.err).toContain(
        'work is a fleet link; only you, at the computer, can move it: run talos-app peer add work --url https://other.example.com/hook/peer/cn_new in your own terminal',
      )
      expect(bytes(hh.home)).toBe(before.cfg)
      expect(secrets.data).toEqual(before.secrets)
      expect(revoked(hh.home)).toBe(true)
      expect(existsSync(file)).toBe(true)
    })
  }

  test('CLAUDECODE alone (a terminal, no agent profile) also refuses the move', async () => {
    const { hh, secrets } = await fleetLink()
    const before = bytes(hh.home)
    const r = await cli(['peer', 'add', 'work', '--url', NEW], {
      secret: FAKE_SECRET,
      env: { CLAUDECODE: '1' },
    })
    expect(r.code).toBe(1)
    expect(r.err).toContain('is a fleet link')
    expect(bytes(hh.home)).toBe(before)
    expect(await secrets.get(PEER_SECRET_SERVICE, peerSecretAccount('work'))).toBe(OLD_SECRET)
    expect(revoked(hh.home)).toBe(true)
  })

  test('an agent moving a link that is not a fleet link works as before', async () => {
    const { hh, file } = await fleetLink(false)
    const r = await cli(['peer', 'add', 'work', '--url', NEW, '--secret-file', file], { peer: { agent: true } })
    expect(r.code, r.err).toBe(0)
    expect(config().peers.find((p) => p.name === 'work')).toEqual({ name: 'work', url: NEW, daily_cap: 9 })
    expect(revoked(hh.home)).toBe(false)
  })

  test('peer fleet on and off change only that entry key, through the config writer', async () => {
    const { hh } = await fleetLink(false)
    const rev = config().rev
    const rest = structuredClone(config())
    const on = await cli(['peer', 'fleet', 'work', 'on'])
    expect(on.code, on.err).toBe(0)
    expect(on.out).toContain('the other machine needs the same mark on its link to this one')
    expect(on.out).toContain('work')
    const after = config()
    expect(after.rev).toBe(rev + 1)
    expect(after.peers.find((p) => p.name === 'work')?.fleet).toBe(true)
    expect({ ...after, rev: 0, peers: after.peers.map((p) => ({ ...p, fleet: undefined })) }).toEqual({
      ...rest,
      rev: 0,
      peers: rest.peers.map((p) => ({ ...p, fleet: undefined })),
    })
    expect(after.peers.find((p) => p.name === 'home')).toEqual(rest.peers.find((p) => p.name === 'home'))
    const off = await cli(['peer', 'fleet', 'work', 'off'])
    expect(off.code, off.err).toBe(0)
    expect(off.out).toContain('the other machine needs the same mark on its link to this one')
    expect(config().peers.find((p) => p.name === 'work')).toEqual({ name: 'work', url: OLD, daily_cap: 9 })
    expect('fleet' in (config().peers.find((p) => p.name === 'work') as object)).toBe(false)
    expect(config().rev).toBe(rev + 2)
    expect(hh.home).toBeTruthy()
  })

  for (const [label, how] of AGENTS) {
    test(`peer fleet is refused when run by an agent (${label}), and nothing is written`, async () => {
      const { hh } = await fleetLink(false)
      const before = bytes(hh.home)
      const r = await cli(['peer', 'fleet', 'work', 'on'], how)
      expect(r.code).toBe(1)
      expect(bytes(hh.home)).toBe(before)
      if (how.terminal !== false) expect(r.err).toContain('only you, at the computer, can mark a fleet link')
    })
  }

  test('CLAUDECODE alone (a terminal) refuses peer fleet with the line', async () => {
    const { hh } = await fleetLink(false)
    const before = bytes(hh.home)
    const r = await cli(['peer', 'fleet', 'work', 'on'], { env: { CLAUDECODE: '1' } })
    expect(r.code).toBe(1)
    expect(r.err).toContain('only you, at the computer, can mark a fleet link')
    expect(bytes(hh.home)).toBe(before)
  })
})
