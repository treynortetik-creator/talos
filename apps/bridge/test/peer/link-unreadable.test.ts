// `peer link` and `peer accept` while peers-inbound.json cannot be read: they say so before any relay call, so no inbox is made, no code
// is spent and nothing is left on a relay; and if the list breaks after the relay calls, accept still removes the inbox it made.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { runCli } from '../../src/cli.ts'
import { type Install, install } from './helpers.ts'

setDefaultTimeout(t(30_000))
const BROKEN = '{"v":1,"peers":[ SECRETMARK-4410'
const HOSTS: Record<string, 'a' | 'b'> = { 'a.example.com': 'a', 'b.example.com': 'b' }
let a: Install
let b: Install
let fetched: string[] = []
let beforeRedeem: (() => void) | undefined

afterEach(async () => {
  await a?.stop()
  await b?.stop()
  beforeRedeem = undefined
})

const byHost = (url: string): Install | undefined => (HOSTS[new URL(url).host] === 'a' ? a : b)

async function pair() {
  a = await install({ to: byHost })
  b = await install({ to: byHost })
  a.relay.peers.publicOrigin = 'https://a.example.com'
  b.relay.peers.publicOrigin = 'https://b.example.com'
  fetched = []
}

const redeemFetch = async (url: string, init: RequestInit): Promise<Response> => {
  fetched.push(url)
  beforeRedeem?.()
  return fetch(`${byHost(url)?.relay.httpUrl}${new URL(url).pathname}`, init)
}

async function cli(h: Install, argv: string[]) {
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
    { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl },
    { peer: { secrets: h.secrets, link: { fetch: redeemFetch } } },
  )
  return { code, all: `${out.join('\n')}\n${err.join('\n')}`, out: out.join('\n') }
}

const breakList = (h: Install) => writeFileSync(join(h.home, 'peers-inbound.json'), BROKEN)

test('peer link refuses before any relay call when the list cannot be read', async () => {
  await pair()
  breakList(a)
  const r = await cli(a, ['peer', 'link', 'work'])
  expect(r.code, r.all).toBe(1)
  expect(r.all).toContain('peers-inbound.json')
  expect(r.all).not.toContain('SECRETMARK')
  expect(a.relay.peers.rows, 'no inbox made on the relay').toEqual([])
  expect(readFileSync(join(a.home, 'peers-inbound.json'), 'utf8')).toBe(BROKEN)
})

test('peer accept refuses before any relay call when the list cannot be read, and the code stays unused', async () => {
  await pair()
  const l = await cli(a, ['peer', 'link', 'work'])
  const code = l.out.split('\n').find((x) => x.startsWith('talos-link:')) as string
  breakList(b)
  const r = await cli(b, ['peer', 'accept', code, '--name', 'home'])
  expect(r.code, r.all).toBe(1)
  expect(r.all).toContain('peers-inbound.json')
  expect(r.all).not.toContain('SECRETMARK')
  expect(fetched, 'the code was not redeemed').toEqual([])
  expect(b.relay.peers.rows, 'no inbox made on our relay').toEqual([])
  expect([...a.relay.peers.links.values()][0]?.state, 'the other side still has the code open').toBe('open')
})

test('peer accept removes the inbox it made when the list breaks after the relay calls', async () => {
  await pair()
  const l = await cli(a, ['peer', 'link', 'work'])
  const code = l.out.split('\n').find((x) => x.startsWith('talos-link:')) as string
  beforeRedeem = () => breakList(b) // the list breaks between the relay calls and the local write
  const r = await cli(b, ['peer', 'accept', code, '--name', 'home'])
  expect(r.code, r.all).toBe(1)
  expect(b.relay.peers.rows, 'the inbox made on our relay was deleted (undo ran)').toEqual([])
  expect(r.all).not.toContain('SECRETMARK')
})
