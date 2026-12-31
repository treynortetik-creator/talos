// One-paste link, two installs: A shows a code, B pastes it, both directions are live. Each install is a real bridge over its own
// FakeRelay (which holds the inbox AND the link routes like the real relay); the redeem call goes from B to A's relay.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parsePeerLinkCode, peerInboxUrl } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { runCli } from '../../src/cli.ts'
import { ConfigFile } from '../../src/config-file.ts'
import { PEER_SECRET_SERVICE, peerSecretAccount, readInboundPeers } from '../../src/peer/records.ts'
import type { Harness } from '../helpers.ts'
import { type Install, install, ownerSays, rowsOf, text } from './helpers.ts'

const HOSTS: Record<string, 'a' | 'b'> = { 'a.example.com': 'a', 'b.example.com': 'b' }
let a: Install
let b: Install
let fetched: string[] = []

afterEach(async () => {
  await a?.stop()
  await b?.stop()
})

const byHost = (url: string): Install | undefined => {
  const k = HOSTS[new URL(url).host]
  return k === 'a' ? a : k === 'b' ? b : undefined
}

async function pair() {
  a = await install({ to: byHost })
  b = await install({ to: byHost })
  a.relay.peers.publicOrigin = 'https://a.example.com'
  b.relay.peers.publicOrigin = 'https://b.example.com'
  fetched = []
}

/** What B's redeem call sends: to the relay of the host in the url, as the guarded fetch would. */
const redeemFetch = async (url: string, init: RequestInit): Promise<Response> => {
  fetched.push(url)
  const target = byHost(url)
  if (!target) return new Response(null, { status: 503 })
  return fetch(`${target.relay.httpUrl}${new URL(url).pathname}`, init)
}

async function cli(h: Install, argv: string[], o: { terminal?: boolean } = {}) {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(
    argv,
    {
      isTerminal: o.terminal ?? true,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      prompt: async () => '',
      readSecret: async () => '',
      sleep: async () => {},
      now: () => Date.now(),
    },
    { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl },
    { peer: { secrets: h.secrets, link: { fetch: redeemFetch } } },
  )
  return { code, out: out.join('\n'), err: err.join('\n'), all: `${out.join('\n')}\n${err.join('\n')}` }
}

const codeOf = (out: string): string => out.split('\n').find((l) => l.startsWith('talos-link:')) as string
const cfg = (h: Harness) => new ConfigFile(join(h.home, 'config.json')).load()
const secretOf = (h: Install, name: string) =>
  h.secrets.data.get(`${PEER_SECRET_SERVICE}\u0000${peerSecretAccount(name)}`)
/** A's bridge picks up what B sent back (its poll). */
/** How long a driven poll may take (longer on a slow machine: TALOS_TEST_TIME_FACTOR). */
const POLL_MS = t(6000)
/** A wait for the other side, with the same slack. */
const WAIT_MS = t(6000)
setDefaultTimeout(t(90_000))

/** Drives A's poll until `ok`, up to POLL_MS. The loop is the wait: no fixed wait after it, only the check. */
async function pollUntil(h: Install, ok: () => boolean, what: string) {
  const end = Date.now() + POLL_MS
  while (!ok() && Date.now() < end) {
    await h.bridge.poll()
    if (!ok()) await new Promise((r) => setTimeout(r, 100)) // timing-ok: the pause between two polls
  }
  expect(ok(), `${what}: not within ${POLL_MS} ms of driven polls`).toBe(true)
}
const files = (h: Harness): string =>
  ['bridge.log', 'config.json', 'peers-inbound.json']
    .map((f) => (existsSync(join(h.home, f)) ? readFileSync(join(h.home, f), 'utf8') : ''))
    .join('\n')

describe('one paste links both directions', () => {
  test('link, accept, collect, then a message each way', async () => {
    await pair()
    const l = await cli(a, ['peer', 'link', 'work'])
    expect(l.code, l.err).toBe(0)
    const code = codeOf(l.out)
    expect(l.all).not.toContain('whsec_')
    expect(existsSync(join(a.home, 'peer-secrets')) ? readdirSync(join(a.home, 'peer-secrets')) : []).toEqual([])
    expect(readInboundPeers(a.home)[0]).toMatchObject({ name: 'work', link: { by: 'link', state: 'open' } })

    const acc = await cli(b, ['peer', 'accept', code, '--name', 'home'])
    expect(acc.code, acc.err).toBe(0)
    expect(acc.all).not.toContain('whsec_')
    // B: A's inbox url is built from the code's host and conn id, A's secret is in the key store, B's own inbox exists
    const aConn = a.relay.peers.rows[0]?.conn_id as string
    expect(cfg(b).peers).toEqual([{ name: 'home', url: peerInboxUrl('https://a.example.com', aConn), daily_cap: 50 }])
    expect(secretOf(b, 'home')).toBe(a.relay.peers.rows[0]?.secrets[0] as string)
    expect(b.relay.peers.rows.map((r) => r.name)).toEqual(['home'])
    expect(readInboundPeers(b.home)[0]).toMatchObject({ name: 'home', link: { by: 'accept', state: 'done' } })

    // A collects
    await pollUntil(a, () => cfg(a).peers.length === 1, 'A collects')
    const bConn = b.relay.peers.rows[0]?.conn_id as string
    expect(cfg(a).peers).toEqual([{ name: 'work', url: peerInboxUrl('https://b.example.com', bConn), daily_cap: 50 }])
    expect(secretOf(a, 'work')).toBe(b.relay.peers.rows[0]?.secrets[0] as string)
    expect(readInboundPeers(a.home)[0]?.link?.state).toBe('done')

    // both directions land
    const ab = await a.bridge.callTool('peer_send', { peer: 'work', text: 'hello from A', label: 'TASK' })
    expect(ab.isError, text(ab)).toBeFalsy()
    await waitFor(() => b.peerNotes().length === 1, WAIT_MS, 'A to B')
    expect(b.peerNotes()[0]?.meta).toMatchObject({ peer: 'home', trust: 'external' })
    const ba = await b.bridge.callTool('peer_send', { peer: 'home', text: 'hello from B', label: 'TASK' })
    expect(ba.isError, text(ba)).toBeFalsy()
    await waitFor(() => a.peerNotes().length === 1, WAIT_MS, 'B to A')
    expect(a.peerNotes()[0]?.meta).toMatchObject({ peer: 'work', trust: 'external' })

    // no secret and no code token anywhere the owner or a log can see
    const token = (parsePeerLinkCode(code) as { ok: true; value: { token: string } }).value.token
    const secrets = [secretOf(a, 'work') as string, secretOf(b, 'home') as string]
    const seen = [acc.all, files(a), files(b), ...rowsOf(a), ...rowsOf(b)].join('\n')
    for (const s of [...secrets, token, code]) expect(seen).not.toContain(s)
    for (const s of secrets) expect(l.all).not.toContain(s)
    expect(seen).not.toContain('whsec_')
  })
})

describe('a link that does not finish on A', () => {
  test('A re-checks what the relay hands over: an http url or a bad secret is refused, nothing stored', async () => {
    for (const bad of ['url', 'secret'] as const) {
      await pair()
      const code = codeOf((await cli(a, ['peer', 'link', 'work'])).out)
      expect((await cli(b, ['peer', 'accept', code, '--name', 'home'])).code).toBe(0)
      const l = [...a.relay.peers.links.values()][0] as { backUrl?: string; backSecret?: string }
      if (bad === 'url') l.backUrl = `http://b.example.com/hook/peer/${'cn_BBBBBBBBBBBBBBBBBBBBBB'}`
      else l.backSecret = 'whsec_short'
      await pollUntil(a, () => readInboundPeers(a.home)[0]?.link?.state === 'closed', `the row (${bad})`)
      expect(cfg(a).peers).toEqual([])
      expect(secretOf(a, 'work')).toBeUndefined()
      expect(readInboundPeers(a.home)[0]?.link?.state).toBe('closed')
      await a.stop()
      await b.stop()
    }
  })
})

describe('the code is checked before anything is sent', () => {
  test('an IP literal, http, a port, a stray path or garbage is refused with no fetch and no inbox', async () => {
    await pair()
    const conn = 'cn_abcdefghijklmnopqrstuv'
    const tok = 'A'.repeat(43)
    for (const bad of [
      `talos-link:127.0.0.1/${conn}/${tok}`,
      `talos-link:8.8.8.8/${conn}/${tok}`,
      `talos-link:a.example.com:8443/${conn}/${tok}`,
      `http://a.example.com/${conn}/${tok}`,
      `talos-link:localhost/${conn}/${tok}`,
      `talos-link:a.example.com/${conn}/${tok}/more`,
      'not a code',
    ]) {
      const r = await cli(b, ['peer', 'accept', bad, '--name', 'home'])
      expect(r.code, bad).toBe(1)
      expect(r.all).not.toContain(tok) // the code is never echoed back
    }
    expect(fetched).toEqual([])
    expect(b.relay.peers.rows).toEqual([])
    expect(b.relay.http.some((h) => h.path === '/bridge/peers')).toBe(false)
  })
})

describe('a code that cannot be used', () => {
  test("A already sends to an older peer of the same name: a failed config write keeps that peer's own key and entry", async () => {
    await pair()
    const code = codeOf((await cli(a, ['peer', 'link', 'work'])).out)
    expect((await cli(b, ['peer', 'accept', code, '--name', 'home'])).code).toBe(0)
    const old = { name: 'work', url: peerInboxUrl('https://c.example.com', `cn_${'C'.repeat(22)}`), daily_cap: 50 }
    new ConfigFile(join(a.home, 'config.json')).update((c) => ({ ...c, peers: [old] }))
    const oldKey = `whsec_${Buffer.alloc(32, 7).toString('base64')}`
    await a.secrets.set(PEER_SECRET_SERVICE, peerSecretAccount('work'), oldKey)
    const cfgFile = a.bridge.ctx.config
    cfgFile.refresh()
    cfgFile.update = () => {
      throw new Error('disk full')
    }
    await pollUntil(a, () => readInboundPeers(a.home)[0]?.link?.state === 'closed', 'the link to close')
    expect(secretOf(a, 'work')).toBe(oldKey)
    expect(cfg(a).peers).toEqual([old])
  })
})

describe('the gate, from an agent run', () => {
  test('lock on: link and accept are refused; nothing is called', async () => {
    await pair()
    for (const h of [a, b]) new ConfigFile(join(h.home, 'config.json')).update((c) => ({ ...c, settings_lock: true }))
    const l = await cli(a, ['peer', 'link', 'work'], { terminal: false })
    expect(l.code).toBe(1)
    const r = await cli(
      b,
      ['peer', 'accept', `talos-link:a.example.com/cn_abcdefghijklmnopqrstuv/${'A'.repeat(43)}`, '--name', 'home'],
      { terminal: false },
    )
    expect(r.code).toBe(1)
    expect(fetched).toEqual([])
    expect(a.relay.peers.rows).toEqual([])
    // a terminal still runs
    expect((await cli(a, ['peer', 'link', 'work'])).code).toBe(0)
  })

  test("the owner's paste as his latest words: accept runs from the agent; outside text after it refuses", async () => {
    await pair()
    const code = codeOf((await cli(a, ['peer', 'link', 'work'])).out)
    await ownerSays(b, `link with my work Talos: ${code}`)
    const ok = await cli(b, ['peer', 'accept', code, '--name', 'home'], { terminal: false })
    expect(ok.code, ok.err).toBe(0)
    // a second code, but outside text reached the agent after the owner's words
    const code2 = codeOf((await cli(a, ['peer', 'link', 'other'])).out)
    b.bridge.ctx.store.kvSet('outside_text_at:general', String(Date.now() + 1000))
    const no = await cli(b, ['peer', 'accept', code2, '--name', 'two'], { terminal: false })
    expect(no.code).toBe(1)
    expect(b.relay.peers.rows.map((r) => r.name)).toEqual(['home'])
    // Asking for a code only warns. Accepting one above still needs the owner's own request.
    const link = await cli(b, ['peer', 'link', 'third'], { terminal: false })
    expect(link.code, link.err).toBe(0)
    expect(parsePeerLinkCode(codeOf(link.out))).toBeTruthy()
  })
})

describe('a list of linked agents that cannot be read', () => {
  test('a list that breaks while a code is redeemed still cleans up the key and the inbox', async () => {
    await pair()
    const code = codeOf((await cli(a, ['peer', 'link', 'work'])).out)
    const set = b.secrets.set.bind(b.secrets)
    b.secrets.set = async (s, k, v) => {
      await set(s, k, v)
      writeFileSync(join(b.home, 'peers-inbound.json'), '{')
      throw new Error('disk full')
    }
    const acc = await cli(b, ['peer', 'accept', code, '--name', 'home'])
    expect(acc.code).toBe(1)
    expect(secretOf(b, 'home')).toBeUndefined()
    expect(b.relay.peers.rows).toEqual([])
  })
})
