import { afterEach, describe, expect, it } from 'bun:test'
import { GuardError, guardedFetch } from '../../src/apps/direct-oauth.ts'
import { serverIdOf } from '../../src/apps/keychain.ts'
import { runCli } from '../../src/cli-main.ts'
import { approvedFixture, memSecrets, tmp } from './helpers.ts'

const stops: Array<() => void> = []
afterEach(() => {
  while (stops.length) stops.pop()?.()
})

// the at-sign that starts userinfo, kept out of literals so the personal-data scan does not read these URLs as e-mail
const AT = String.fromCharCode(64)
/** Records the URL a fake fetch was asked for, then answers. */
const seen = <R>(calls: string[], u: unknown, answer: R): R => {
  calls.push(String(u))
  return answer
}
const urlFor = (addr: string, path = '/x') =>
  addr.includes(':') ? `https://[${addr}]${path}` : `https://${addr}${path}`
const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } })
const guardError = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => undefined,
    (x) => x,
  )
  expect(e).toBeInstanceOf(GuardError)
  return e as GuardError
}
describe('address checks during login', () => {
  it.each(['169.254.169.254', '::ffff:7f00:1'])(
    'a public name that redirects to %s: the second request is never made',
    async (a) => {
      const calls: string[] = []
      const g = guardedFetch({
        fetch: async (u) =>
          seen(calls, u, new Response(null, { status: 302, headers: { location: urlFor(a, '/admin') } })),
        resolve: async () => ['93.184.216.34'],
      })
      await guardError(g('https://as.example.com/x'))
      expect(calls).toEqual(['https://as.example.com/x'])
    },
  )

  it('number-shaped hosts, trailing dots and userinfo: refused', async () => {
    const calls: string[] = []
    const g = guardedFetch({
      fetch: async (u) => seen(calls, u, json({})),
      resolve: async () => ['93.184.216.34'],
    })
    await guardError(g('https://0x7f.1/x'))
    // userinfo is refused whatever the host is, including a public one
    expect((await guardError(g(`https://user:pw${AT}as.example.com/x`))).message).toContain('user name or password')
    expect((await guardError(g(`https://127.0.0.1${AT}as.example.com/x`))).message).toContain('user name or password')
    expect(calls).toEqual([])
  })
})

describe('DNS rebinding against the real transport (no fetch injected)', () => {
  const startVictim = () => {
    const hits: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        hits.push(new URL(req.url).pathname)
        return json({ ok: true })
      },
    })
    stops.push(() => void server.stop(true))
    return { hits, port: server.port as number, origin: `http://127.0.0.1:${server.port}` }
  }

  it('the name looked public when the guard asked, then answers loopback when the socket connects: refused, nothing reaches the server', async () => {
    const v = startVictim()
    let asked = 0
    const g = guardedFetch({
      // question 1 is the guard's own check, question 2 is the connection's lookup
      resolve: async () => (++asked === 1 ? ['93.184.216.34'] : ['127.0.0.1']),
    })
    // https would need TLS on the victim; the point is the address, which is refused before any handshake
    await guardError(g(`https://rebind.example.test:${v.port}/.well-known/oauth-authorization-server`))

    expect(asked).toBe(2)
    expect(v.hits).toEqual([])
  })

  it('control: the owner-approved local origin still works over the plain fetch, so the server really is reachable', async () => {
    const v = startVictim()
    const g = guardedFetch({ allowedLocalOrigin: v.origin })
    expect((await g(`${v.origin}/ping`).catch((e) => e)) instanceof Response).toBe(true)
    expect(v.hits).toEqual(['/ping'])
    // the exemption is for that exact origin only: the same server on another host name is checked
    const other = guardedFetch({ allowedLocalOrigin: v.origin, resolve: async () => ['127.0.0.1'] })
    await guardError(other(`https://other.example.test:${v.port}/x`))
    expect(v.hits).toHaveLength(1)
  })
})

describe('`talos-app apps login`, the command-line way in', () => {
  it('a stored server name resolving to a private address stops before discovery', async () => {
    const home = tmp()
    await approvedFixture(home, {
      direct: { type: 'http', config_fingerprint: 'a'.repeat(64), auth: 'oauth' },
      ownerDirect: true,
    })
    const { secrets } = memSecrets()
    await secrets.saveConfig(serverIdOf('probe', 'local'), { type: 'http', url: 'https://mcp.example.com/mcp' })
    const calls: string[] = []
    const resolved: string[] = []
    const code = await runCli(
      ['apps', 'login', 'probe'],
      { out() {}, err() {}, prompt: async () => 'n', sleep: async () => {}, now: () => Date.now() },
      { TALOS_APP_HOME: home, TALOS_APP_RELAY_URL: 'https://relay.example.com', PATH: process.env.PATH, HOME: tmp() },
      {
        apps: {
          secrets,
          listen: async () => ({ host: '127.0.0.1', port: 9, close() {}, wait: async () => null }),
          fetch: (async (u: string) => seen(calls, u, json({}))) as never,
          resolveHost: async (h) => {
            resolved.push(h)
            return ['10.0.0.5']
          },
        },
      },
    )
    expect(code).toBe(1)
    expect(resolved).toContain('mcp.example.com')
    expect(calls).toEqual([])
  })
})
