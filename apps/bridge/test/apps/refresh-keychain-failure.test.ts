// The real connector and MCP client against a sign-in server that retires a refresh token as soon as it is used. Whatever single
// or repeated Keychain failure hits the save after a refresh, the owner stays signed in once the Keychain works again (#2283).
import { afterEach, describe, expect, it } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import type { CatalogServerT } from '../../src/apps/catalog.ts'
import { DirectPool, realDirectConnector } from '../../src/apps/direct.ts'
import { KeychainError, ServerSecrets, serverIdOf } from '../../src/apps/keychain.ts'
import { nullLogger } from '../../src/log.ts'
import { MemoryKeychain } from './helpers.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

/** One origin that is both the MCP server and its sign-in server. Only the newest access and refresh tokens are good. */
function rotatingServer(onRefreshed: () => void) {
  /** `access`: the one access token that is good; -1 once it has run out. */
  const s = { n: 0, access: 0, reused: 0, calls: 0 }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname.startsWith('/.well-known/oauth-protected-resource'))
        return Response.json({ resource: `${u.origin}/mcp`, authorization_servers: [u.origin] })
      if (u.pathname.startsWith('/.well-known/oauth-authorization-server'))
        return Response.json({
          issuer: u.origin,
          authorization_endpoint: `${u.origin}/authorize`,
          token_endpoint: `${u.origin}/token`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        })
      if (u.pathname === '/token') {
        const form = new URLSearchParams(await req.text())
        if (form.get('refresh_token') !== `fake-r${s.n}`) {
          s.reused++
          return Response.json({ error: 'invalid_grant' }, { status: 400 })
        }
        s.access = ++s.n
        onRefreshed()
        return Response.json({ access_token: `fake-a${s.n}`, token_type: 'Bearer', refresh_token: `fake-r${s.n}` })
      }
      if (u.pathname !== '/mcp') return new Response('', { status: 404 })
      if (req.method !== 'POST') return new Response('', { status: 405 })
      if (req.headers.get('authorization') !== `Bearer fake-a${s.access}`) return new Response('', { status: 401 })
      const m = (await req.json()) as { id?: number; method: string; params?: { protocolVersion?: string } }
      if (m.id === undefined) return new Response(null, { status: 202 })
      if (m.method === 'tools/call') s.calls++
      const result =
        m.method === 'initialize'
          ? {
              protocolVersion: m.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'x', version: '1' },
            }
          : m.method === 'tools/list'
            ? { tools: [] }
            : { content: [{ type: 'text', text: 'ok' }] }
      return Response.json({ jsonrpc: '2.0', id: m.id, result })
    },
  })
  cleanups.push(() => server.stop(true))
  return { s, url: `${server.url.origin}/mcp` }
}

async function setup() {
  const kc = new MemoryKeychain()
  let steps: number | undefined // Keychain steps since the refresh; undefined until there was one
  let fail = { from: 99, count: 0, landed: false }
  const failsNow = () => {
    if (steps === undefined) return false
    const at = steps++
    return at >= fail.from && at < fail.from + fail.count
  }
  const locked = () => new KeychainError('locked', 'unavailable')
  const secrets = new ServerSecrets({
    read: async (a) => {
      if (failsNow()) throw locked()
      return kc.read(a)
    },
    write: async (a, v) => {
      const no = failsNow()
      if (!no || fail.landed) await kc.write(a, v)
      if (no) throw locked()
    },
    delete: async (a) => {
      if (failsNow()) throw locked()
      await kc.delete(a)
    },
  })
  const { s, url } = rotatingServer(() => {
    steps ??= 0
  })
  const server = {
    server: 'probe',
    source: 'local',
    tools: [],
    resources: [],
    direct: { type: 'http', config_fingerprint: 'a'.repeat(64), auth: 'oauth' },
  } as unknown as CatalogServerT
  const id = serverIdOf('probe', 'local')
  await secrets.saveConfig(id, { type: 'http', url })
  await secrets.saveOauth(id, {
    tokens: { access_token: 'fake-a0', token_type: 'Bearer', refresh_token: 'fake-r0' },
    client_info: { client_id: 'c1' },
  })
  const poolOf = (x: ServerSecrets) => {
    const pool = new DirectPool({ connector: realDirectConnector, secrets: x, clock: fakeClock(), log: nullLogger })
    cleanups.push(() => pool.closeAll())
    return pool
  }
  return {
    s,
    server,
    pool: poolOf(secrets),
    restart: () => poolOf(new ServerSecrets(kc)),
    break: (f: typeof fail) => {
      fail = f
    },
    heal: () => {
      fail = { from: 99, count: 0, landed: false }
    },
  }
}

describe('a Keychain failure right after a token refresh', () => {
  const windows = [0, 1, 2, 3, 4, 5].flatMap((from) =>
    [1, 2, 99].flatMap((count) => [false, true].map((landed) => ({ from, count, landed }))),
  )
  for (const open of [false, true])
    it(`costs at most that one call, never the sign-in (${open ? 'on an open connection' : 'while connecting'})`, async () => {
      for (const w of windows) {
        const at = JSON.stringify(w)
        const t = await setup()
        if (open) await t.pool.callTool(t.server, 'peek', {})
        t.break(w)
        t.s.access = -1 // ran out: only the refresh token is still good
        await t.pool.callTool(t.server, 'peek', {}).catch(() => {})
        t.heal()
        await t.pool.callTool(t.server, 'peek', {})
        await t.restart().callTool(t.server, 'peek', {})
        expect([at, t.s.n, t.s.reused]).toEqual([at, 1, 0])
      }
    })
})
