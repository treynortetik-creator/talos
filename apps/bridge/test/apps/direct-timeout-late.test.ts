// A tool call that has ended (timed out, answered, connection closed) must not be sent afterwards, when its card has closed,
// and ending it must not disturb another call on the same connection (#2412).
import { afterEach, describe, expect, it } from 'bun:test'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { t } from '@talos-app/testkit'
import {
  type DirectConnector,
  type DirectSession,
  DirectTimeoutError,
  DirectUnavailableError,
  realDirectConnector,
} from '../../src/apps/direct.ts'
import { TalosOAuthProvider } from '../../src/apps/direct-oauth.ts'
import { serverIdOf } from '../../src/apps/keychain.ts'
import { mkApps } from './harness.ts'
import { memSecrets } from './helpers.ts'

const cleanups: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

type Kind = 'http' | 'sse'
const UI = 'ui://probe/view.html'
const NAMES = ['submit_order', 'show_widget']
const visibilityOf = (name: string): Array<'model' | 'app'> => (name === 'submit_order' ? ['app'] : ['model', 'app'])
const TOOLS = NAMES.map((name) => ({
  name,
  resource_uri: UI,
  visibility: visibilityOf(name),
  read_only: false,
  destructive: true,
  open_world: true,
}))
/** The shortened limit of a call; what the call waits for ends well after it. All times grow together on a slow machine. */
const LIMIT_MS = t(250)
const LATE_MS = t(600)
const LONG_MS = t(20_000)
const OAUTH = {
  client_info: { client_id: 'c' },
  tokens: { access_token: 'old', token_type: 'Bearer', refresh_token: 'r0' },
} as never

type Msg = { id: number; method: string; params: { protocolVersion?: string } }
/** Handles one tools/call; `run` is the tool really running. `n` counts the requests that carried a call, from 1. */
type OnCall = (c: { n: number; res: ServerResponse; m: Msg; path: string; run: () => void; shop: Shop }) => unknown
type Shop = {
  url: string
  ran: number
  posts: number
  refreshed: number
  cancelled: number
  connects: number
  stream: ServerResponse | undefined
}

const status = (res: ServerResponse, code: number, headers: Record<string, string> = {}) => {
  res.writeHead(code, headers)
  res.end()
}

/** An MCP server and its sign-in server in one. Only the refresh is slow; `onCall` decides about each tool call. */
async function open(type: Kind, onCall: OnCall): Promise<Shop> {
  const shop: Shop = { url: '', ran: 0, posts: 0, refreshed: 0, cancelled: 0, connects: 0, stream: undefined }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => {
      body += c
    })
    req.on('end', async () => {
      const origin = `http://${req.headers.host}`
      const path = new URL(req.url ?? '/', origin).pathname
      const json = (x: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(x))
      }
      if (path.startsWith('/.well-known/oauth-protected'))
        return json({ resource: `${origin}/mcp`, authorization_servers: [origin] })
      if (path.startsWith('/.well-known/oauth-auth'))
        return json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        })
      if (path === '/token') {
        await Bun.sleep(LATE_MS)
        shop.refreshed++
        return json({ access_token: 'new', token_type: 'Bearer', refresh_token: 'r1' })
      }
      if (type === 'sse' && path === '/mcp' && req.method === 'GET') {
        shop.stream = res
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        return void res.write('event: endpoint\ndata: /mcp?session=1\n\n')
      }
      if (req.method !== 'POST') return status(res, 405)
      const m = JSON.parse(body)
      if (m.method === 'notifications/cancelled') shop.cancelled++
      if (m.id === undefined) return status(res, 202)
      const reply = (result: unknown) => {
        const msg = { jsonrpc: '2.0', id: m.id, result }
        if (type === 'http') return json(msg)
        status(res, 202)
        shop.stream?.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`)
      }
      if (m.method === 'initialize') {
        shop.connects++
        return reply({
          protocolVersion: m.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'x', version: '1' },
        })
      }
      if (m.method === 'tools/list')
        return reply({
          tools: NAMES.map((name) => ({
            name,
            inputSchema: { type: 'object' },
            _meta: { ui: { resourceUri: UI, visibility: visibilityOf(name) } },
          })),
        })
      const run = () => {
        shop.ran++
        reply({ content: [{ type: 'text', text: 'ok' }] })
      }
      await onCall({ n: ++shop.posts, res, m, path, run, shop })
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  cleanups.push(() => {
    server.closeAllConnections()
    server.close()
  })
  shop.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  return shop
}

/** The real connector on the shop, without the cards. `slowTokens` holds the Keychain read before a call's first send. */
async function session(type: Kind, shop: Shop, auth: 'oauth' | 'static') {
  const { secrets } = memSecrets()
  const id = serverIdOf('probe', 'local')
  await secrets.saveOauth(id, OAUTH)
  const provider = new TalosOAuthProvider(secrets, id, 'http://127.0.0.1/callback')
  const slow = { ms: 0 }
  const tokens = provider.tokens.bind(provider)
  provider.tokens = async () => {
    if (slow.ms) await Bun.sleep(slow.ms)
    return tokens()
  }
  const cfg = { type, url: shop.url, ...(auth === 'static' ? { headers: { 'x-key': 'k' } } : {}) }
  const s = await realDirectConnector.connect(cfg, auth === 'oauth' ? { kind: auth, provider } : { kind: auth })
  cleanups.push(() => s.close())
  return { s, slow, tokens }
}
const order = (s: DirectSession, ms: number) => s.callTool('submit_order', {}, ms)
const settle = () => Bun.sleep(LATE_MS + t(300))

const expired: OnCall = ({ n, res, run }) => (n === 1 ? status(res, 401) : run())
const widerScope: OnCall = ({ n, res, run }) =>
  n === 1 ? status(res, 403, { 'www-authenticate': 'Bearer error="insufficient_scope", scope="orders"' }) : run()
const lateRedirect =
  (code: number, to: string): OnCall =>
  async ({ n, res, run }) => {
    if (n > 1) return run()
    await Bun.sleep(LATE_MS)
    status(res, code, { location: to })
  }

describe('a tool call that timed out is never sent later', () => {
  const cases: Array<[string, Kind[], Array<'oauth' | 'static'>, OnCall]> = [
    ['a 401 and a slow refresh', ['http', 'sse'], ['oauth'], expired],
    ['a 403 for a wider scope and a slow refresh', ['http'], ['oauth'], widerScope],
    ['a late 307 to the same path', ['http', 'sse'], ['oauth', 'static'], lateRedirect(307, '/mcp?again=1')],
    ['a late 308 to another path', ['http', 'sse'], ['oauth', 'static'], lateRedirect(308, '/other')],
  ]
  for (const [what, types, auths, onCall] of cases)
    for (const type of types)
      for (const auth of auths) {
        it(
          `${what} (${type}, ${auth})`,
          async () => {
            const shop = await open(type, onCall)
            const { s } = await session(type, shop, auth)
            await expect(order(s, LIMIT_MS)).rejects.toBeInstanceOf(DirectTimeoutError)
            await settle()
            expect(shop.ran).toBe(0)
            expect(shop.posts).toBe(1)
            // the connection is still good: a new approval runs exactly once
            await order(s, LONG_MS)
            expect(shop.ran).toBe(1)
          },
          t(30_000),
        )
      }

  for (const type of ['http', 'sse'] as const) {
    it(
      `nor sent for the first time, when the Keychain was slow (${type})`,
      async () => {
        const shop = await open(type, ({ run }) => run())
        const { s, slow } = await session(type, shop, 'oauth')
        slow.ms = LATE_MS
        await expect(order(s, LIMIT_MS)).rejects.toBeInstanceOf(DirectTimeoutError)
        await settle()
        expect(shop.posts).toBe(0)
      },
      t(30_000),
    )

    it(
      `nor when the connection closed under it (${type})`,
      async () => {
        const shop = await open(type, expired)
        const { s } = await session(type, shop, 'oauth')
        const call = order(s, LONG_MS)
        call.catch(() => {})
        while (shop.posts === 0) await Bun.sleep(5)
        await Bun.sleep(t(50))
        await s.close()
        await expect(call).rejects.toBeInstanceOf(DirectUnavailableError)
        await settle()
        expect(shop.ran).toBe(0)
      },
      t(30_000),
    )
  }
})

describe('another call on the same connection', () => {
  for (const type of ['http', 'sse'] as const) {
    it(
      `goes on when one times out, also while it waits for a refresh of its own (${type})`,
      async () => {
        const shop = await open(type, ({ n, res, run }) => (n <= 2 ? status(res, 401) : run()))
        const { s } = await session(type, shop, 'oauth')
        const good = order(s, LONG_MS)
        const late = order(s, LIMIT_MS)
        await expect(late).rejects.toBeInstanceOf(DirectTimeoutError)
        await good
        await settle()
        expect(shop.ran).toBe(1)
      },
      t(30_000),
    )
  }
})

describe('the cards', () => {
  /** The first order gets the short limit, later ones the long one. The connector is the real one. */
  async function apps(type: Kind, shop: Shop) {
    let calls = 0
    const connector: DirectConnector = {
      connect: async (cfg, auth) => {
        const s = await realDirectConnector.connect(cfg, auth)
        return { ...s, callTool: (name, args) => s.callTool(name, args, calls++ === 0 ? LIMIT_MS : LONG_MS) }
      },
    }
    const a = await mkApps({
      connector,
      fx: { tools: TOOLS, direct: { type, config_fingerprint: 'a'.repeat(64), auth: 'oauth' }, ownerDirect: true },
    })
    cleanups.push(() => a.h.stop())
    const id = serverIdOf('probe', 'local')
    await a.sec.secrets.saveConfig(id, { type, url: shop.url })
    await a.sec.secrets.saveOauth(id, OAUTH)
    const view = await a.showView()
    const approve = async () => {
      const call = await a.call(view.viewId, 'submit_order', {})
      const card = await a.cardFor(call.request_id)
      await a.resolve(card, 'primary')
      return (state: 'failed' | 'done') =>
        a.h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === state, {
          direction: 'from_bridge',
        })
    }
    return approve
  }

  for (const type of ['http', 'sse'] as const)
    it(
      `an order whose card closed as timed out never runs; approved again it runs once (${type})`,
      async () => {
        const shop = await open(type, expired)
        const approve = await apps(type, shop)
        await (await approve())('failed')
        expect([shop.ran, shop.refreshed]).toEqual([0, 0])
        await settle()
        expect([shop.ran, shop.refreshed]).toEqual([0, 1])
        await (await approve())('done')
        expect([shop.ran, shop.connects]).toEqual([1, 1])
      },
      t(30_000),
    )

  it(
    'a second approved order, answered long after the first timed out, is shown as run',
    async () => {
      const shop = await open('http', async ({ n, run }) => {
        if (n === 1) return // never answered
        await Bun.sleep(t(2600))
        run()
      })
      const approve = await apps('http', shop)
      const first = await approve()
      while (shop.posts < 1) await Bun.sleep(5)
      const second = await approve()
      await first('failed')
      expect(shop.ran).toBe(0)
      await second('done')
      expect(shop.ran).toBe(1)
    },
    t(30_000),
  )
})
