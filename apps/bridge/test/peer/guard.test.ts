// The guarded fetch of the sender: a name that resolves to nothing is a network error (retried); a private address stops at once.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { BlockedAddressError } from '@talos-app/protocol/guarded-fetch'
import { t, waitFor } from '@talos-app/testkit'
import { guardedWith, PeerService } from '../../src/peer/service.ts'
import { type Install, install, linkBoth, rowsOf } from './helpers.ts'

// a refused send is seen after a driven wait (waitFor scales its 4 s by 3), so the runner's own 5 s limit would cut it short
setDefaultTimeout(t(20_000))

let a: Install | undefined
let b: Install | undefined
afterEach(async () => {
  await a?.stop()
  await b?.stop()
  a = b = undefined
})

async function withResolver(resolve: (h: string) => Promise<string[]>) {
  a = await install()
  b = await install()
  await linkBoth(a, b)
  a.bridge.ctx.config.update((c) => ({
    ...c,
    peers: [{ name: 'work', url: 'https://peer.example.com/hook/peer/cn_x', daily_cap: 50 }],
  }))
  return new PeerService(a.bridge.ctx, { secrets: a.secrets, clock: a.clock, resolve })
}

const OWN = 'tail1234.ts.net'

/** A sender whose peer is `host`, with a fake `tailscale` that says the owner's tailnet is `suffix` (undefined: no tailscale). */
async function withTailnetPeer(host: string, suffix: string | undefined, resolve: (h: string) => Promise<string[]>) {
  a = await install()
  b = await install()
  await linkBoth(a, b)
  a.bridge.ctx.config.update((c) => ({
    ...c,
    peers: [{ name: 'work', url: `https://${host}/hook/peer/cn_x`, daily_cap: 50 }],
  }))
  return new PeerService(a.bridge.ctx, {
    secrets: a.secrets,
    clock: a.clock,
    resolve,
    tailnetSuffix: async () => (suffix === undefined ? { read: false } : { read: true, suffix }),
  })
}

const outboxState = (): string =>
  ((a as Install).bridge.ctx.store.db.query('SELECT state FROM peer_outbox').get() as { state: string }).state

describe('the sender address check', () => {
  test('a lookup that returns no addresses is retried', async () => {
    const svc = await withResolver(async () => [])
    await svc.send({ peer: 'work', text: 'hello' })
    await waitFor(() => (a as Install).bridge.ctx.peers?.ledger.outbox !== undefined, 1000)
    await new Promise((r) => setTimeout(r, 300))
    const row = (a as Install).bridge.ctx.store.db.query('SELECT state, attempts FROM peer_outbox').get() as {
      state: string
      attempts: number
    }
    expect(row).toEqual({ state: 'pending', attempts: 1 })
    expect(rowsOf(a as Install).some((row) => row.includes('Talos will not contact'))).toBe(false)
    svc.stop()
  })

  test('a private address stops at once', async () => {
    const svc = await withResolver(async () => ['10.0.0.5'])
    await svc.send({ peer: 'work', text: 'hello' })
    await waitFor(() => rowsOf(a as Install).some((row) => row.includes('Talos will not contact')), 4000, 'the row')
    svc.stop()
  })

  // The refusals below happen before any socket opens, so they prove the sender's rule without sending a packet anywhere.
  const refusedAtOnce = async (svc: PeerService) => {
    await svc.send({ peer: 'work', text: 'hello' })
    await waitFor(() => rowsOf(a as Install).some((row) => row.includes('Talos will not contact')), 4000, 'the row')
    expect(outboxState()).toBe('refused')
    svc.stop()
  }

  test('a name on the owner own tailnet that resolves to a private address is refused at once', async () => {
    await refusedAtOnce(await withTailnetPeer(`mac.${OWN}`, OWN, async () => ['10.0.0.5']))
  })

  test('a name on the owner own tailnet that resolves to loopback is refused at once', async () => {
    await refusedAtOnce(await withTailnetPeer(`mac.${OWN}`, OWN, async () => ['127.0.0.1']))
  })

  test('a name on ANOTHER tailnet that resolves into the tailnet is refused at once: the config having it is not enough', async () => {
    await refusedAtOnce(await withTailnetPeer('mac.other99.ts.net', OWN, async () => ['fd7a:115c:a1e0::1']))
  })

  test('when the tailnet cannot be read, a send to a tailnet name that resolves into the tailnet is RETRIED, not refused', async () => {
    const svc = await withTailnetPeer(`mac.${OWN}`, undefined, async () => {
      return ['fd7a:115c:a1e0::1']
    })
    await svc.send({ peer: 'work', text: 'hello' })
    await waitFor(
      () =>
        ((a as Install).bridge.ctx.store.db.query('SELECT attempts FROM peer_outbox').get() as { attempts: number })
          .attempts === 1,
      4000,
      'the retry',
    )
    expect(outboxState()).toBe('pending')
    expect(rowsOf(a as Install).some((row) => row.includes('Talos will not contact'))).toBe(false)
    svc.stop()
  })

  test('the reader fails on the first try and works on the next: the first is a plain error, the next goes out as the owner own tailnet', async () => {
    let up = false
    const calls: boolean[] = []
    const fake = (o: { allowTailnet?: boolean }) => async (url: string | URL | Request) => {
      calls.push(o.allowTailnet === true)
      if (o.allowTailnet !== true) throw new BlockedAddressError('no', new URL(String(url)).hostname)
      return new Response('{}', { status: 200 })
    }
    const f = guardedWith(
      async () => ['fd7a:115c:a1e0::1'],
      async () => (up ? { read: true, suffix: OWN } : { read: false }),
      fake as never,
    )
    const url = `https://mac.${OWN}/hook/peer/cn_x`
    const first = await f(url, {}).then(
      () => undefined,
      (e) => e,
    )
    expect(first).toBeInstanceOf(Error)
    expect(first).not.toBeInstanceOf(BlockedAddressError)
    up = true
    expect((await f(url, {})).status).toBe(200)
    expect(calls).toEqual([false, true])
  })

  test('a name on another tailnet stays a FINAL refusal even when the tailnet was read', async () => {
    const f = guardedWith(
      async () => ['fd7a:115c:a1e0::1'],
      async () => ({ read: true, suffix: OWN }),
      (() => async (url: string) => {
        throw new BlockedAddressError('no', new URL(url).hostname)
      }) as never,
    )
    const e = await f('https://mac.other99.ts.net/hook/peer/cn_x', {}).then(
      () => undefined,
      (x) => x,
    )
    expect(e).toBeInstanceOf(BlockedAddressError)
  })

  test('a name on the owner own tailnet that resolves to a tailnet address goes through the guard (it is tried, not refused)', async () => {
    let asked = 0
    // IPv6 tailnet address: with no tailnet route on this machine the connect fails at once, so no packet leaves
    const svc = await withTailnetPeer(`mac.${OWN}`, OWN, async () => {
      asked++
      return ['fd7a:115c:a1e0::1']
    })
    await svc.send({ peer: 'work', text: 'hello' })
    await waitFor(() => asked > 0, 4000, 'the lookup')
    await new Promise((r) => setTimeout(r, t(500)))
    expect(rowsOf(a as Install).some((row) => row.includes('Talos will not contact'))).toBe(false)
    expect(outboxState()).not.toBe('refused')
    svc.stop()
  })
})
