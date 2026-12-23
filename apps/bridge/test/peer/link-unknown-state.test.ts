// A relay newer than this bridge may answer the link poll with a state or a field this build does not know (#1031). The poll must
// read it, not throw: an unknown state counts as `redeemed`, an extra field is ignored, and a broken answer still errors.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'
import { generateBridgeKey, peerInboxUrl } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { runCli } from '../../src/cli.ts'
import { ConfigFile } from '../../src/config-file.ts'
import { createLogger } from '../../src/log.ts'
import { readInboundPeers } from '../../src/peer/records.ts'
import type { Harness } from '../helpers.ts'
import { type Install, install, rowsOf } from './helpers.ts'

setDefaultTimeout(t(90_000))

const KEY = await generateBridgeKey().then((k) => ({
  privateKey: k.privateKey,
  publicKeyB64: k.publicKeyB64,
  keyId: k.keyId,
}))

// ---- the whole poll, over the fake relay pair ----

const HOSTS: Record<string, 'a' | 'b'> = { 'a.example.com': 'a', 'b.example.com': 'b' }
let a: Install
let b: Install
const byHost = (url: string): Install | undefined => (HOSTS[new URL(url).host] === 'a' ? a : b)
const cfg = (h: Harness) => new ConfigFile(join(h.home, 'config.json')).load()
const logged: string[] = []

afterEach(async () => {
  await a?.stop()
  await b?.stop()
})

/** A mints a code, B accepts it; A's relay then answers the poll through `rewrite` instead of as it was. */
async function linkedAwaitingCollect(rewrite: (body: Record<string, unknown>) => Record<string, unknown>) {
  logged.length = 0
  a = await install({ to: byHost, bridge: { logger: createLogger(null, 'warn', (line) => logged.push(line)) } })
  b = await install({ to: byHost })
  a.relay.peers.publicOrigin = 'https://a.example.com'
  b.relay.peers.publicOrigin = 'https://b.example.com'
  const redeemFetch = async (url: string, init: RequestInit): Promise<Response> =>
    fetch(`${(byHost(url) as Install).relay.httpUrl}${new URL(url).pathname}`, init)
  const run = async (h: Install, argv: string[]) => {
    const out: string[] = []
    const code = await runCli(
      argv,
      {
        isTerminal: true,
        out: (l) => out.push(l),
        err: (l) => out.push(l),
        prompt: async () => '',
        readSecret: async () => '',
        sleep: async () => {},
        now: () => Date.now(),
      },
      { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl },
      { peer: { secrets: h.secrets, link: { fetch: redeemFetch } } },
    )
    return { code, out: out.join('\n') }
  }
  const minted = await run(a, ['peer', 'link', 'work'])
  expect(minted.code, minted.out).toBe(0)
  const code = minted.out.split('\n').find((l) => l.startsWith('talos-link:')) as string
  const acc = await run(b, ['peer', 'accept', code, '--name', 'home'])
  expect(acc.code, acc.out).toBe(0)
  const peers = a.relay.peers as unknown as { getLink(name: string): { status: number; body: unknown } }
  const real = peers.getLink.bind(peers)
  peers.getLink = (name) => {
    const r = real(name)
    return r.status === 200 ? { status: 200, body: rewrite({ ...(r.body as Record<string, unknown>) }) } : r
  }
}

describe('the poll with an unknown relay state', () => {
  test('a new state with the url and secret collects the link as a redeem does', async () => {
    await linkedAwaitingCollect((body) =>
      body.state === 'redeemed' ? { ...body, state: 'confirmed', shiny: 1 } : body,
    )
    await pollUntil(() => cfg(a).peers.length === 1)
    const bConn = b.relay.peers.rows[0]?.conn_id as string
    expect(cfg(a).peers).toEqual([{ name: 'work', url: peerInboxUrl('https://b.example.com', bConn), daily_cap: 50 }])
    expect(readInboundPeers(a.home)[0]?.link?.state).toBe('done')
    expect(logged.join('')).toContain('unknown relay state read as redeemed')
    expect(logged.join('')).not.toContain('peer link not collected')
  })

  test('a new state with no url or secret announces no link and ends the link as unfinished, as a bare redeem does', async () => {
    await linkedAwaitingCollect((body) => (body.state === 'redeemed' ? { state: 'confirmed' } : body))
    await pollUntil(() => readInboundPeers(a.home)[0]?.link?.state === 'closed')
    expect(cfg(a).peers).toEqual([])
    expect(readInboundPeers(a.home)[0]?.link?.state).toBe('closed')
    const rows = rowsOf(a)
    expect(rows.filter((r) => r.startsWith('Linked with'))).toEqual([])
    expect(rows.filter((r) => r.includes("didn't finish on this side"))).toHaveLength(1)
    expect(logged.join('')).toContain('unknown relay state read as redeemed')
    expect(logged.join('')).not.toContain('peer link not collected')
  })
})

/** Drives A's poll until `ok` (the loop is the wait), up to a scaled limit. */
async function pollUntil(ok: () => boolean): Promise<void> {
  const end = Date.now() + t(6000)
  while (!ok() && Date.now() < end) {
    await a.bridge.poll()
    await new Promise((r) => setTimeout(r, t(100)))
  }
  expect(ok(), 'not within the limit of driven polls').toBe(true)
}
