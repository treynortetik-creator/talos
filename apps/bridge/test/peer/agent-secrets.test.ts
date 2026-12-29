// The agent runs `peer ...` with no terminal: it never sees a secret (a 0600 file carries it), `peer add --secret-file` takes it
// from that file, and the creator's copy goes when the first message arrives. Fixed fake secrets only.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { runCli } from '../../src/cli.ts'
import { ConfigFile } from '../../src/config-file.ts'
import { PEER_SECRET_SERVICE, PEERS_INBOUND_FILE, peerSecretAccount, readInboundPeers } from '../../src/peer/records.ts'
import { deleteIfSame, deletePeerSecretFile, readSecretFile } from '../../src/peer/secret-file.ts'
import { validPeerSecret } from '../../src/peer/sign.ts'
import { type Harness, startHarness } from '../helpers.ts'
import { deliver, FAKE_SECRET, type Install, install, linkBoth, memorySecrets } from './helpers.ts'

let h: (Harness & { secrets: ReturnType<typeof memorySecrets> }) | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
async function start() {
  const base = await startHarness({ startBridge: false, cliStub: true })
  h = Object.assign(base, { secrets: memorySecrets() })
  return h
}
async function cli(argv: string[]) {
  const hh = h as NonNullable<typeof h>
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(
    argv,
    {
      isTerminal: false,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      prompt: async () => '',
      readSecret: async () => '',
      sleep: async () => {},
      now: () => Date.now(),
    },
    { TALOS_APP_HOME: hh.home, TALOS_APP_RELAY_URL: hh.relay.httpUrl },
    { peer: { secrets: hh.secrets } },
  )
  return { code, out: out.join('\n'), err: err.join('\n') }
}
const dir = () => join((h as Harness).home, 'peer-secrets')
const file = (n = 'work') => join(dir(), `${n}.secret`)
const URL_ARG = 'https://work-inbox.example.com/hook/peer/cn_fakefakefakefakefake0'
const mode = (p: string) => statSync(p).mode & 0o777
const put = (p: string, body: string, m = 0o600) => {
  mkdirSync(join(p, '..'), { recursive: true, mode: 0o700 })
  writeFileSync(p, body, { mode: m })
  chmodSync(p, m)
}

describe('an agent run of peer create / rotate', () => {
  test('create puts no secret on stdout or stderr; the file is 0600 in a 0700 folder and holds a valid secret', async () => {
    await start()
    const r = await cli(['peer', 'create', 'work'])
    expect(r.code, r.err).toBe(0)
    expect(r.out + r.err).not.toMatch(/whsec_/)
    expect(mode(dir())).toBe(0o700)
    expect(mode(file())).toBe(0o600)
    expect(validPeerSecret(readFileSync(file(), 'utf8').trim())).toBe(true)
  })
  test('a symlink at the path is refused and what it points to is not written', async () => {
    await start()
    mkdirSync(dir(), { recursive: true, mode: 0o700 })
    const target = join((h as Harness).home, 'elsewhere.txt')
    writeFileSync(target, 'keep')
    symlinkSync(target, file())
    const r = await cli(['peer', 'create', 'work'])
    expect(r.code).toBe(1)
    expect(readFileSync(target, 'utf8')).toBe('keep')
  })
})

describe('peer add --secret-file', () => {
  const add = () => cli(['peer', 'add', 'work', '--url', URL_ARG, '--secret-file', file()])
  test('a good file: stored in the secret store, the link made, the file deleted', async () => {
    await start()
    put(file(), `${FAKE_SECRET}\n`)
    const r = await add()
    expect(r.code, r.err).toBe(0)
    expect(await (h as NonNullable<typeof h>).secrets.get(PEER_SECRET_SERVICE, peerSecretAccount('work'))).toBe(
      FAKE_SECRET,
    )
    expect(new ConfigFile(join((h as Harness).home, 'config.json')).load().peers.map((p) => p.name)).toEqual(['work'])
    expect(existsSync(file())).toBe(false)
    expect(r.out + r.err).not.toContain(FAKE_SECRET)
  })
  test('a mode wider than 0600 is refused and the file kept', async () => {
    await start()
    put(file(), FAKE_SECRET, 0o644)
    const r = await add()
    expect(r.code).toBe(1)
    expect(existsSync(file())).toBe(true)
  })
  test('a secret anywhere in argv is still refused', async () => {
    await start()
    const r = await cli(['peer', 'add', 'work', '--url', URL_ARG, '--secret-file', FAKE_SECRET])
    expect(r.code).toBe(1)
    expect(r.err).toContain('never goes on the command line')
  })
})

describe('the order of a create, and what a failed write leaves', () => {
  test('the secret file is written before the local inbox record: a write that fails leaves no record and says what to run', async () => {
    await start()
    rmSync(dir(), { recursive: true, force: true })
    writeFileSync(dir(), 'a file where the folder goes') // nothing can be written under it
    try {
      const r = await cli(['peer', 'create', 'work'])
      expect(r.code).toBe(1)
      expect(r.err).toContain('peer remove work --inbox-only') // only the inbox was made: a plain remove would take an outbound link too
      expect(r.err.replaceAll('peer remove work --inbox-only', '')).not.toContain('peer remove work')
      expect(r.out + r.err).not.toMatch(/whsec_/)
      expect(readInboundPeers((h as Harness).home)).toEqual([])
      expect(existsSync(join((h as Harness).home, PEERS_INBOUND_FILE))).toBe(false)
    } finally {
      rmSync(dir(), { force: true })
    }
  })
})

describe('secret files: leftovers, odd names, a swapped file', () => {
  test('a file swapped after it was read is kept, not deleted', async () => {
    await start()
    put(file(), FAKE_SECRET)
    const read = readSecretFile(file())
    expect(read.secret).toBe(FAKE_SECRET)
    put(join(dir(), 'other'), FAKE_SECRET)
    renameSync(join(dir(), 'other'), file()) // a different file now sits at the path
    expect(deleteIfSame(file(), read.id)).toBe('changed')
    expect(existsSync(file())).toBe(true)
    const same = readSecretFile(file())
    expect(deleteIfSame(file(), same.id)).toBe('deleted')
    expect(deleteIfSame(file(), same.id)).toBe('gone')
  })
})

describe('the inbound side: create, rotate and a hand-edited name', () => {
  let a: Install | undefined
  let b: Install | undefined
  afterEach(async () => {
    await a?.stop()
    await b?.stop()
    a = b = undefined
  })
  test('a hand-edited ../x in peers-inbound.json deletes nothing outside peer-secrets/', async () => {
    a = await install({ to: () => b })
    b = await install({ to: () => a })
    await linkBoth(a, b)
    writeFileSync(join(a.home, 'x.secret'), 'keep')
    writeFileSync(
      join(a.home, PEERS_INBOUND_FILE),
      JSON.stringify({ v: 1, peers: [{ name: '../x', conn_id: 'cn_handeditedhandedited0' }] }),
    )
    await deliver(a, '../x', {}, 'cn_handeditedhandedited0')
    await a.bridge.inbound?.idle()
    expect(readFileSync(join(a.home, 'x.secret'), 'utf8')).toBe('keep')
    const { home } = a
    expect(() => deletePeerSecretFile(home, '../x')).toThrow()
    expect(readFileSync(join(home, 'x.secret'), 'utf8')).toBe('keep')
  })
})
