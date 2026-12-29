// The connect-time half of the address check, against real sockets: a local server counts how often it was really contacted.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BlockedAddressError, createGuardedFetch } from '../src/guarded-fetch.ts'

let server: http.Server
let port = 0
let hits: string[] = []

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url ?? '')
    if (req.url === '/redirect') res.writeHead(302, { location: '/other' })
    res.end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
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

describe('what a permitted request does', () => {
  it('does not follow a redirect: the caller sees the 302 and decides', async () => {
    hits = []
    const f = createGuardedFetch({ resolve: answer('127.0.0.1'), allowLoopback: true })
    const res = await f(`http://x.example.test:${port}/redirect`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/other')
    expect(hits).toEqual(['/redirect'])
  })
})
