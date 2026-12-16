// `peer remove` while the bridge is collecting that link (#1611): the removed peer stays removed. No record, no config peer, no
// secret and no row about it, wherever in the collect the removal lands. The collector runs on a real bridge's context with the
// relay's answer scripted; the removal is the real CLI command.
import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { runCli } from '../../src/cli.ts'
import { ConfigFile } from '../../src/config-file.ts'
import { collectPeerLinks } from '../../src/peer/link-collect.ts'
import { addInboundPeer, readInboundPeers, removeInboundPeer } from '../../src/peer/records.ts'
import { RelayHttpError } from '../../src/relay-http.ts'
import { FAKE_SECRET, type Install, install, rowsOf } from './helpers.ts'

let a: Install

afterEach(async () => {
  await a?.stop()
})

const redeemed = {
  state: 'redeemed' as const,
  back_url: 'https://relay.example.com/hook/peer/cn_BBBBBBBBBBBBBBBBBBBBBB',
  back_secret: FAKE_SECRET,
}

/** An install that showed a link code for `work` and is waiting for the other side. */
async function waiting(): Promise<number> {
  a = await install()
  const now = Date.now()
  addInboundPeer(a.home, {
    name: 'work',
    conn_id: 'cn_AAAAAAAAAAAAAAAAAAAAAA',
    link: { by: 'link', state: 'open', until: now + 60_000 },
  })
  return now
}

async function peerRemove(extra: string[] = []): Promise<void> {
  const code = await runCli(
    ['peer', 'remove', 'work', ...extra],
    {
      isTerminal: true,
      out: () => {},
      err: () => {},
      prompt: async () => '',
      readSecret: async () => '',
      sleep: async () => {},
      now: () => Date.now(),
    },
    { TALOS_APP_HOME: a.home, TALOS_APP_RELAY_URL: a.relay.httpUrl },
    { peer: { secrets: a.secrets } },
  )
  expect(code).toBe(0)
}

const collect = (now: number, getPeerLink: () => Promise<unknown>): Promise<void> =>
  collectPeerLinks({ ...a.bridge.ctx, http: { getPeerLink } } as never, now)

const left = () => ({
  inbound: readInboundPeers(a.home).map((p) => p.name),
  config: new ConfigFile(join(a.home, 'config.json')).load().peers.map((p) => p.name),
  secrets: a.secrets.data.size,
  rows: rowsOf(a).filter((r) => r.includes('work') && /link/i.test(r) && /didn't|taken|try again/.test(r)),
})
const nothing = { inbound: [], config: [], secrets: 0, rows: [] }

test('removed while the relay answers "redeemed"', async () => {
  const now = await waiting()
  await collect(now, async () => {
    await peerRemove()
    return redeemed
  })
  expect(left()).toEqual(nothing)
})

test('removed while the relay answers 404: no closed record comes back and nothing is said', async () => {
  const now = await waiting()
  await collect(now, async () => {
    await peerRemove()
    throw new RelayHttpError(404, 'not found')
  })
  expect(left()).toEqual(nothing)
})

for (const at of ['get', 'set'] as const)
  test(`removed during the collector's key store ${at}`, async () => {
    const now = await waiting()
    const real = a.secrets[at].bind(a.secrets) as (...x: string[]) => Promise<never>
    let once = false
    Object.assign(a.secrets, {
      [at]: async (...x: string[]) => {
        const out = await real(...x)
        if (!once) {
          once = true
          await peerRemove()
        }
        return out
      },
    })
    await collect(now, async () => redeemed)
    expect(once).toBe(true)
    expect(left()).toEqual(nothing)
  })

test('collected while `peer remove` is still deleting the old secret', async () => {
  const now = await waiting()
  const real = a.secrets.delete.bind(a.secrets)
  let once = false
  a.secrets.delete = async (service, account) => {
    await real(service, account)
    if (!once) {
      once = true
      await collect(now, async () => redeemed)
    }
  }
  await peerRemove()
  expect(once).toBe(true)
  expect(left()).toEqual(nothing)
})

test('the inbox alone removed during the key store write: an older outbound link of that name keeps its own key', async () => {
  const now = await waiting()
  const before = `whsec_${Buffer.alloc(32, 3).toString('base64')}`
  const url = 'https://old.example.com/hook/peer/cn_CCCCCCCCCCCCCCCCCCCCCC'
  a.bridge.ctx.config.update((c) => ({ ...c, peers: [{ name: 'work', url, daily_cap: 5 }] }))
  await a.secrets.set('com.talos.app.peer', 'peer:work', before)
  const kept = [...a.secrets.data.entries()]
  const real = a.secrets.set.bind(a.secrets)
  let once = false
  a.secrets.set = async (service, account, value) => {
    await real(service, account, value)
    if (!once) {
      once = true
      removeInboundPeer(a.home, 'work') // what `--inbox-only` does on this machine
    }
  }
  await collect(now, async () => redeemed)
  expect(once).toBe(true)
  expect(readInboundPeers(a.home)).toEqual([])
  expect(a.bridge.ctx.config.config.peers).toEqual([{ name: 'work', url, daily_cap: 5 }])
  expect([...a.secrets.data.entries()]).toEqual(kept)
})
