import { afterEach, expect, test } from 'bun:test'
import { collectPeerLinks } from '../../src/peer/link-collect.ts'
import { addInboundPeer, readInboundPeers, removeInboundPeer } from '../../src/peer/records.ts'
import { FAKE_SECRET, type Install, install } from './helpers.ts'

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

const collect = (now: number, getPeerLink: () => Promise<unknown>): Promise<void> =>
  collectPeerLinks({ ...a.bridge.ctx, http: { getPeerLink } } as never, now)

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
