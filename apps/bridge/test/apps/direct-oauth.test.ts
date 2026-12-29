import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { fakeClock } from '@talos-app/testkit'
import { bunCallbackListener, GuardError, guardedFetch, runLogin } from '../../src/apps/direct-oauth.ts'
import { ServerSecrets, serverIdOf } from '../../src/apps/keychain.ts'
import { memSecrets } from './helpers.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

it('sign-in metadata must match the issuer and use safe endpoints', async () => {
  const issuer = 'https://as.example.com'
  const check = (metadata: Record<string, unknown>) =>
    guardedFetch({
      fetch: async () => Response.json({ issuer, token_endpoint: `${issuer}/t`, ...metadata }),
      resolve: async () => ['93.184.216.34'],
    })(`${issuer}/.well-known/oauth-authorization-server`)
  expect((await check({})).status).toBe(200)
  for (const metadata of [
    { issuer: 'https://other.example.com' },
    { token_endpoint: 'http://as.example.com/t' },
    { registration_endpoint: `https://u:p${String.fromCharCode(64)}as.example.com/r` },
  ]) {
    await expect(check(metadata)).rejects.toBeInstanceOf(GuardError)
  }
})

// ---- a local test authorization server (fixture, test-only) ------------------------------------------------------------

function startAs() {
  const registered: unknown[] = []
  const codes = new Map<string, { challenge: string; redirect: string }>()
  const mcp = '/mcp'
  let origin = ''
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const u = new URL(req.url)
      const j = (o: unknown, status = 200) =>
        new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
      if (u.pathname === mcp)
        return new Response('', {
          status: 401,
          headers: {
            'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${mcp}"`,
          },
        })
      if (u.pathname.startsWith('/.well-known/oauth-protected-resource'))
        return j({ resource: `${origin}${mcp}`, authorization_servers: [origin] })
      if (u.pathname.startsWith('/.well-known/oauth-authorization-server'))
        return j({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        })
      if (u.pathname === '/register' && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>
        registered.push(body)
        return j({ ...body, client_id: `client-${registered.length}` }, 201)
      }
      if (u.pathname === '/authorize') {
        const code = `code-${codes.size + 1}`
        codes.set(code, {
          challenge: u.searchParams.get('code_challenge') ?? '',
          redirect: u.searchParams.get('redirect_uri') ?? '',
        })
        const to = new URL(u.searchParams.get('redirect_uri') ?? '')
        to.searchParams.set('code', code)
        to.searchParams.set('state', u.searchParams.get('state') ?? '')
        return new Response(null, { status: 302, headers: { location: to.toString() } })
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        const form = new URLSearchParams(await req.text())
        const grant = form.get('grant_type') ?? ''
        if (grant === 'authorization_code') {
          const c = codes.get(form.get('code') ?? '')
          const verifier = form.get('code_verifier') ?? ''
          const challenge = createHash('sha256').update(verifier).digest('base64url')
          if (!c || c.challenge !== challenge || c.redirect !== form.get('redirect_uri'))
            return j({ error: 'invalid_grant' }, 400)
          return j({ access_token: 'at-1', token_type: 'Bearer', refresh_token: 'rt-1', expires_in: 3600 })
        }
        return j({ error: 'invalid_grant' }, 400)
      }
      return new Response('nf', { status: 404 })
    },
  })
  origin = `http://127.0.0.1:${server.port}`
  cleanups.push(() => void server.stop(true))
  return { origin, url: `${origin}${mcp}`, registered }
}

describe('apps login against a local test authorization server', () => {
  const io = () => {
    const lines: string[] = []
    const url = Promise.withResolvers<string>()
    const asked: string[] = []
    return {
      lines,
      url: url.promise,
      asked,
      io: {
        print: (l: string) => {
          lines.push(l)
          if (l.startsWith('http://127.0.0.1')) url.resolve(l)
        },
        confirm: async (q: string) => {
          asked.push(q)
          return false
        },
      },
    }
  }
  /** The "browser": opens the printed URL, follows the authorize redirect, hits the loopback callback. */
  const browse = async (url: Promise<string>) => {
    const res = await fetch(await url, { redirect: 'manual' })
    return () => fetch(res.headers.get('location') as string)
  }

  it('full flow: PKCE S256, dynamic registration, tokens in the Keychain only, nothing token-like on disk, no opener spawned', async () => {
    const as = startAs()
    const { secrets } = memSecrets()
    const t = io()
    const spawns: unknown[] = []
    const realSpawn = Bun.spawn
    ;(Bun as { spawn: unknown }).spawn = (...a: unknown[]) => {
      spawns.push(a)
      return (realSpawn as (...x: unknown[]) => unknown)(...a)
    }
    cleanups.push(() => {
      ;(Bun as { spawn: unknown }).spawn = realSpawn
    })
    const id = serverIdOf('probe', 'local')
    const done = runLogin({
      serverUrl: as.url,
      secrets,
      serverId: id,
      io: t.io,
      guard: { allowedLocalOrigin: as.origin },
    })
    const b = await browse(t.url)
    expect((await b()).status).toBe(200)
    expect(await done).toEqual({ ok: true })
    expect(spawns).toEqual([]) // nothing was opened for the owner

    expect((as.registered[0] as { redirect_uris: string[] }).redirect_uris[0]).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
    )
    // tokens and the registration are in the Keychain only
    const stored = (await secrets.loadOauth(id)) as {
      tokens: { access_token: string; refresh_token: string }
      client_info: { client_id: string }
    }
    expect(stored.tokens.access_token).toBe('at-1')
    expect(stored.client_info.client_id).toBe('client-1')

    expect(t.lines.join('\n')).not.toContain('at-1')
  })
  it('a sign-out while the sign-in page is open stops the sign-in, and nothing is stored', async () => {
    const as = startAs()
    const { secrets, kc } = memSecrets()
    const id = serverIdOf('p', 'l')
    const t = io()
    const guard = { allowedLocalOrigin: as.origin }
    const done = runLogin({ serverUrl: as.url, secrets, serverId: id, io: t.io, guard })
    const b = await browse(t.url)
    await new ServerSecrets(kc).logout(id)
    await b()
    expect((await done).ok).toBe(false)
    expect([...kc.items.keys()]).toEqual([])
  })
  it('an interrupted sign-in preserves the stored account', async () => {
    const as = startAs()
    const { secrets } = memSecrets()
    const id = serverIdOf('probe', 'local')
    const retired = {
      client_info: { client_id: 'client-0' },
      tokens: { access_token: 'old', token_type: 'Bearer', refresh_token: 'retired' },
    }
    await secrets.saveOauth(id, retired)
    const r = await runLogin({
      serverUrl: as.url,
      secrets,
      serverId: id,
      io: io().io,
      guard: { allowedLocalOrigin: as.origin },
      listen: async () => ({ host: '127.0.0.1', port: 9, wait: async () => null, close() {} }),
    })
    expect(r.ok).toBe(false)
    expect(await secrets.loadOauth(id)).toEqual(retired)
  })
  it('the loopback callback accepts the right state once', async () => {
    const l = await bunCallbackListener({ timeoutMs: 5000 })
    try {
      expect(l.host).toBe('127.0.0.1')
      const url = `http://127.0.0.1:${l.port}/callback?code=ok&state=`
      const done = l.wait('expected')
      expect((await fetch(`${url}wrong`)).status).toBe(400)
      expect((await fetch(`${url}expected`)).status).toBe(200)
      expect(await done).toEqual({ code: 'ok' })
      expect(await l.wait('expected')).toBeNull()
    } finally {
      l.close()
    }
  })
  it('an expired callback accepts nothing', async () => {
    const clock = fakeClock()
    const l = await bunCallbackListener({
      timeoutMs: 300000,
      setTimer: (f, ms) => clock.setTimeout(f, ms),
      clearTimer: (h) => clock.clearTimeout(h),
    })
    const done = l.wait('expected')
    clock.advance(300000)
    expect(await done).toBeNull()
  })
  it('different sites: the owner is asked, and N stops before anything is printed to open', async () => {
    const fake = {
      resolve: async () => ['93.184.216.34'],
      fetch: (async (u: string | URL) => {
        const s = String(u)
        const j = (o: unknown, status = 200) =>
          new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
        if (s.includes('oauth-protected-resource'))
          return j({
            resource: 'https://mcp.example.com/mcp',
            authorization_servers: ['https://auth.other.example.net'],
          })
        if (s.includes('oauth-authorization-server'))
          return j({
            issuer: 'https://auth.other.example.net',
            authorization_endpoint: 'https://auth.other.example.net/authorize',
            token_endpoint: 'https://auth.other.example.net/token',
            registration_endpoint: 'https://auth.other.example.net/register',
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
          })
        if (s.endsWith('/register')) return j({ client_id: 'c', redirect_uris: [] }, 201)
        return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer' } })
      }) as typeof fetch,
    }
    const { secrets } = memSecrets()
    const t = io()
    const r = await runLogin({
      serverUrl: 'https://mcp.example.com/mcp',
      secrets,
      serverId: serverIdOf('p', 'l'),
      io: t.io,
      guard: fake,
      listen: async () => ({ host: '127.0.0.1', port: 9, close() {}, wait: async () => null }),
    })
    expect(r).toEqual({ ok: false, reason: 'stopped at your request' })
    expect(t.asked[0]).toContain('auth.other.example.net')
    expect(t.lines.some((l) => l.startsWith('https://'))).toBe(false)
  })
})
