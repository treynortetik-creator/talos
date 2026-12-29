import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { makeDirectConnector } from '../../src/apps/direct.ts'
import { TalosOAuthProvider } from '../../src/apps/direct-oauth.ts'
import { memSecrets } from './helpers.ts'

const realFetch = globalThis.fetch
let calls: Array<{ method: string; url: string }> = []

beforeEach(() => {
  calls = []
  // The MCP endpoint itself goes over the global fetch. Every request that reaches it is recorded; the endpoint asks for sign-in.
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u instanceof Request ? u.url : u)
    calls.push({ method: init?.method ?? 'GET', url })
    if (url.includes('/.well-known/')) return new Response('{}', { status: 404 })
    return new Response('', {
      status: 401,
      headers: {
        'www-authenticate': 'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"',
      },
    })
  }) as never
})
afterEach(() => {
  globalThis.fetch = realFetch
})

const provider = () => new TalosOAuthProvider(memSecrets().secrets, 'srv', 'http://127.0.0.1:9/callback')
const signInRequests = () =>
  calls.filter((c) => c.url.includes('/.well-known/') || c.url.includes('/oauth') || c.url.includes('/token'))

const noNetwork = makeDirectConnector({ resolve: async () => [] })
describe('realDirectConnector with an OAuth provider: sign-in requests go through the address check', () => {
  it('control: an owner-approved local server (a loopback literal) does get its sign-in discovery over the plain fetch', async () => {
    await noNetwork
      .connect({ type: 'http', url: 'http://127.0.0.1:9/mcp' }, { kind: 'oauth', provider: provider() })
      .catch(() => {})
    expect(signInRequests().length).toBeGreaterThan(0)
  })

  it('a named https server that resolves to a private address is refused at the address check, and nothing is sent to it', async () => {
    const asked: string[] = []
    const connector = makeDirectConnector({
      resolve: async (h) => {
        asked.push(h)
        return ['10.0.0.5']
      },
    })
    const e = await connector
      .connect({ type: 'http', url: 'https://mcp.example.test/mcp' }, { kind: 'oauth', provider: provider() })
      .then(
        () => undefined,
        (x) => x,
      )
    expect(e).toBeInstanceOf(Error)
    expect(asked).toContain('mcp.example.test') // the guard really resolved and judged the name
    expect(signInRequests()).toEqual([])
  })
})
