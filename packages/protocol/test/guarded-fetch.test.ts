// The connect-time half of the address check, against real sockets: a local server counts how often it was really contacted.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import corpus from '../fixtures/address-corpus.json' with { type: 'json' }
import { isTailnetAddress } from '../src/address.ts'
import { BlockedAddressError, checkedLookup, createGuardedFetch } from '../src/guarded-fetch.ts'

// every address any caller must refuse, as a host in a URL (a zone id cannot sit in a URL host)
const everyBlocked = [...corpus.core, ...corpus.embedded, ...corpus.alsoBlocked.filter((a) => !a.includes('%'))]

// the at-sign that starts userinfo, kept out of literals so the personal-data scan does not read these URLs as e-mail
const AT = String.fromCharCode(64)

let server: http.Server
let port = 0
let hits: Array<{ method: string; url: string; body: string }> = []

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      hits.push({ method: req.method ?? '', url: req.url ?? '', body: Buffer.concat(chunks).toString() })
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/other' }).end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain' }).end('hello from the local server')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
})
afterAll(async () => {
  server.closeAllConnections()
  await new Promise((r) => server.close(r))
})

const answer =
  (...addrs: string[]) =>
  async () =>
    addrs
const refused = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => undefined,
    (x) => x,
  )
  expect(e).toBeInstanceOf(BlockedAddressError)
  return e as BlockedAddressError
}

describe('a name is checked at the moment of connecting (DNS rebinding)', () => {
  it('a name that resolves to the local server is refused and the server is never contacted', async () => {
    hits = []
    const f = createGuardedFetch({ resolve: answer('127.0.0.1') })
    await refused(f(`http://rebind.example.test:${port}/secret`))
    expect(hits).toEqual([])
  })

  it('control: the same request does reach the server when loopback is explicitly allowed, so the refusal above is the check, not a dead server', async () => {
    hits = []
    const f = createGuardedFetch({ resolve: answer('127.0.0.1'), allowLoopback: true })
    const res = await f(`http://rebind.example.test:${port}/ok`)
    expect(await res.text()).toBe('hello from the local server')
    expect(hits.map((h) => h.url)).toEqual(['/ok'])
  })

  it('a resolver that answers public to the first caller and loopback afterwards cannot get a connection past the lookup', async () => {
    hits = []
    let calls = 0
    // a caller-side pre-check would see 93.184.216.34; the socket's own lookup is the second question
    const resolve = async () => (++calls === 1 ? ['93.184.216.34'] : ['127.0.0.1'])
    expect(await resolve()).toEqual(['93.184.216.34'])
    const f = createGuardedFetch({ resolve })
    await refused(f(`http://rebind.example.test:${port}/x`))
    expect(hits).toEqual([])
  })

  it('a connection made while the name was allowed is not reused once the name answers with a blocked address', async () => {
    hits = []
    let answerNow = ['127.0.0.1']
    const f = createGuardedFetch({ resolve: async () => answerNow, allowLoopback: true })
    const url = `http://pooled.example.test:${port}/p`
    expect((await f(url)).status).toBe(200)
    expect(hits).toHaveLength(1)
    answerNow = ['10.0.0.5'] // the name now points inside the network; allowLoopback does not cover it
    await refused(f(url))
    expect(hits).toHaveLength(1)
  })

  it('every address in an answer counts: one blocked address among public ones refuses the whole answer', async () => {
    hits = []
    for (const bad of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '::1', 'fd00::1']) {
      const f = createGuardedFetch({ resolve: answer('93.184.216.34', bad, '2606:4700:4700::1111') })
      await refused(f(`http://mixed.example.test:${port}/`))
    }
    expect(hits).toEqual([])
  })
})

describe('literal hosts never reach the lookup, so they are judged first', () => {
  it('blocked literals in every spelling the URL parser produces are refused before a socket opens', async () => {
    hits = []
    const f = createGuardedFetch()
    for (const u of [
      `http://127.0.0.1:${port}/`,
      `http://127.0.0.1.:${port}/`,
      `http://2130706433:${port}/`,
      `http://0x7f.1:${port}/`,
      `http://0177.0.0.1:${port}/`,
      `http://127.1:${port}/`,
      `http://0:${port}/`,
      `http://[::1]:${port}/`,
      `http://[::ffff:127.0.0.1]:${port}/`,
      `http://[::ffff:7f00:1]:${port}/`,
      `http://[0:0:0:0:0:0:0:1]:${port}/`,
      `http://user:pw${AT}127.0.0.1:${port}/`, // userinfo does not change where it goes
      `https://169.254.169.254/latest/meta-data/`,
      `http://[2002:a9fe:a9fe::]/`,
    ])
      await refused(f(u))
    expect(hits).toEqual([])
  })
})

describe('unhappy paths are loud (class 5)', () => {
  it('an empty answer is a refusal, not a pass', async () => {
    await refused(createGuardedFetch({ resolve: answer() })(`http://empty.example.test:${port}/`))
  })
})

describe('what a permitted request does', () => {
  it('does not follow a redirect: the caller sees the 302 and decides', async () => {
    hits = []
    const f = createGuardedFetch({ resolve: answer('127.0.0.1'), allowLoopback: true })
    const res = await f(`http://x.example.test:${port}/redirect`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/other')
    expect(hits.map((h) => h.url)).toEqual(['/redirect'])
  })

  it('an address that is not http or https is refused', async () => {
    await expect(createGuardedFetch()('file:///etc/hosts')).rejects.toThrow(/not http/)
  })
})

describe('allowTailnet: the fleet-link allowance, narrow and off by default', () => {
  // A pre-aborted signal ends a fetch whose host passed the literal check BEFORE any socket opens, so "allowed" is proven
  // without sending a packet to a tailnet address (on a machine that is on a tailnet, that could reach a real peer).
  const never = () => AbortSignal.abort()
  const lookupOf = (opts: Parameters<typeof checkedLookup>[0], host: string) =>
    new Promise<{ err: Error | null; addrs: string[] }>((ok) => {
      checkedLookup(opts)(host, { all: true }, (err, addr) =>
        ok({ err, addrs: Array.isArray(addr) ? addr.map((x) => x.address) : [] }),
      )
    })

  it('a literal tailnet address is allowed through to the connect step (IPv4 and IPv6) and refused by default', async () => {
    for (const lit of ['100.101.102.103', '[fd7a:115c:a1e0::1]']) {
      const on = await createGuardedFetch({ allowTailnet: true })(`http://${lit}:9/`, { signal: never() }).then(
        () => undefined,
        (x) => x,
      )
      expect(on, lit).not.toBeInstanceOf(BlockedAddressError)
      expect((on as Error).name, lit).toBe('AbortError')
      await refused(createGuardedFetch()(`http://${lit}:9/`, { signal: never() }))
    }
  })
  it('with the allowance on, every other blocked literal is still refused', async () => {
    hits = []
    // the tailnet addresses inside the blocked corpus (100.64.0.1, 100.127.255.255) are the ones the allowance is for
    const others = [...corpus.tailnet.stillRefusedOnFleetPath, ...everyBlocked.filter((a) => !isTailnetAddress(a))]
    for (const a of others) {
      const lit = a.includes(':') ? `[${a}]` : a
      await refused(createGuardedFetch({ allowTailnet: true })(`http://${lit}:${port}/`, { signal: never() }))
    }
    expect(hits).toEqual([])
  })
  it('a *.ts.net name that resolves only to tailnet addresses passes the lookup, at the same answer the socket would use', async () => {
    const r = await lookupOf(
      { resolve: answer('100.101.102.103', 'fd7a:115c:a1e0::1'), allowTailnet: true },
      'mac.tail1234.ts.net',
    )
    expect(r.err).toBeNull()
    expect(r.addrs).toEqual(['100.101.102.103', 'fd7a:115c:a1e0::1'])
  })
  it('a *.ts.net name that resolves to a private, loopback, link-local or metadata address, or to a mix, is refused and never contacted', async () => {
    hits = []
    for (const bad of ['127.0.0.1', '::1', '10.0.0.5', '192.168.1.1', '169.254.169.254', 'fe80::1', 'fd00::1']) {
      const f = createGuardedFetch({ resolve: answer(bad), allowTailnet: true, allowLoopback: bad === '127.0.0.1' })
      await refused(f(`http://mac.tail1234.ts.net:${port}/`))
      const mixed = await lookupOf(
        { resolve: answer('100.101.102.103', bad), allowTailnet: true },
        'mac.tail1234.ts.net',
      )
      expect(mixed.err, bad).toBeInstanceOf(BlockedAddressError)
      const mixedPublic = await lookupOf(
        { resolve: answer('93.184.216.34', bad), allowTailnet: true },
        'mac.tail1234.ts.net',
      )
      expect(mixedPublic.err, bad).toBeInstanceOf(BlockedAddressError)
    }
    expect(hits).toEqual([])
  })
  it('any other name that resolves into the tailnet is refused: only the tailnet name can reach the tailnet', async () => {
    for (const a of ['100.101.102.103', 'fd7a:115c:a1e0::1']) {
      const r = await lookupOf({ resolve: answer(a), allowTailnet: true }, 'relay.example.com')
      expect(r.err, a).toBeInstanceOf(BlockedAddressError)
      const lookalike = await lookupOf({ resolve: answer(a), allowTailnet: true }, 'mac.ts.net.example.com')
      expect(lookalike.err, a).toBeInstanceOf(BlockedAddressError)
    }
  })
})
