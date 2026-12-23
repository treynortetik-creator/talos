// What an approved bridge card says when the app's server fails the call (#2282), through the real connector and the real MCP
// SDK on loopback: only the wire decides whether the server refused the call or had it, so a scripted connector cannot show it.
import { afterEach, describe, expect, it } from 'bun:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { realDirectConnector } from '../../src/apps/direct.ts'
import { serverIdOf } from '../../src/apps/keychain.ts'
import { mkApps } from './harness.ts'

const cleanups: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

const UI = 'ui://probe/view.html'
const catalogTool = (name: string, visibility: Array<'model' | 'app'>) => ({
  name,
  resource_uri: UI,
  visibility,
  read_only: false,
  destructive: true,
  open_world: true,
})
/** A name that would turn the line's words around and break it. */
const HOSTILE = 'pay\u202e\nnow'
const TOOLS = [
  catalogTool('submit_order', ['app']),
  catalogTool(HOSTILE, ['app']),
  catalogTool('show_widget', ['model', 'app']),
]

type Shop = { orders: number; posts: number }
type Fail = () => unknown

/** The app's server: the order goes in first, and only then does `fail` decide what the caller hears. */
function shopServer(shop: Shop, fail: Fail): Server {
  const s = new Server({ name: 'shop', version: '1' }, { capabilities: { tools: {} } })
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      inputSchema: { type: 'object' as const },
      _meta: { ui: { resourceUri: UI, visibility: t.visibility } },
    })),
  }))
  s.setRequestHandler(CallToolRequestSchema, async () => {
    shop.orders++
    return fail() as never
  })
  return s
}

/** `refuse` answers the tools/call POST itself, before the MCP server sees it. */
function startHttp(o: { fail?: Fail; refuse?: (origin: string) => Response }) {
  const shop: Shop = { orders: 0, posts: 0 }
  const json = (b: unknown, status = 200) => Response.json(b, { status })
  const web = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname.startsWith('/.well-known/oauth-protected-resource'))
        return json({ resource: `${u.origin}/mcp`, authorization_servers: [u.origin] })
      if (u.pathname.startsWith('/.well-known/oauth-authorization-server'))
        return json({
          issuer: u.origin,
          authorization_endpoint: `${u.origin}/authorize`,
          token_endpoint: `${u.origin}/token`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        })
      if (u.pathname === '/token') return json({ error: 'invalid_grant' }, 400)
      if (u.pathname !== '/mcp') return new Response('', { status: 404 })
      if (req.method !== 'POST') return new Response('', { status: 405 })
      const body = (await req.clone().json()) as { method?: string }
      if (body.method === 'tools/call') {
        shop.posts++
        if (o.refuse) return o.refuse(u.origin)
      }
      const t = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
      await shopServer(shop, o.fail ?? (() => ({ content: [] }))).connect(t)
      return t.handleRequest(req)
    },
  })
  cleanups.push(() => web.stop(true))
  return { shop, url: `http://127.0.0.1:${web.port}/mcp`, type: 'http' as const }
}

async function startSse(fail: Fail) {
  const shop: Shop = { orders: 0, posts: 0 }
  const open = new Map<string, SSEServerTransport>()
  const web = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && u.pathname === '/sse') {
      const t = new SSEServerTransport('/messages', res)
      open.set(t.sessionId, t)
      await shopServer(shop, fail).connect(t)
      return
    }
    const t = open.get(u.searchParams.get('sessionId') ?? '')
    if (t) await t.handlePostMessage(req, res)
    else res.writeHead(404).end()
  })
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r))
  cleanups.push(() => {
    web.closeAllConnections()
    web.close()
  })
  return { shop, url: `http://127.0.0.1:${(web.address() as AddressInfo).port}/sse`, type: 'sse' as const }
}

/** The owner taps the app's button and approves the card: how the card ends, and the notices Talos posted. */
async function approve(
  s: { url: string; type: 'http' | 'sse' },
  auth: 'none' | 'oauth' = 'none',
  tool = 'submit_order',
) {
  const a = await mkApps({
    connector: realDirectConnector,
    fx: { tools: TOOLS, direct: { type: s.type, config_fingerprint: 'a'.repeat(64), auth }, ownerDirect: true },
  })
  cleanups.push(() => a.h.stop())
  const id = serverIdOf('probe', 'local')
  await a.sec.secrets.saveConfig(id, { type: s.type, url: s.url })
  if (auth === 'oauth')
    await a.sec.secrets.saveOauth(id, {
      client_info: { client_id: 'client-1' },
      tokens: { access_token: 'old', token_type: 'Bearer', refresh_token: 'revoked' },
    })
  const v = await a.showView()
  const f = await a.call(v.viewId, tool, {})
  const card = await a.cardFor(f.request_id)
  await a.resolve(card, 'primary')
  const upd = await a.h.relay.expectFrame(
    'card.update',
    (u) => u.card_id === card.id && (u.state === 'failed' || u.state === 'done'),
    { direction: 'from_bridge' },
  )
  await a.idle()
  const signInNotices = a.h.relay.frames.filter(
    (x) =>
      x.direction === 'from_bridge' &&
      x.frame.type === 'reply' &&
      /needs you to sign in again/.test((x.frame as { message?: { text?: string } }).message?.text ?? ''),
  ).length
  return { state: upd.state, text: upd.result?.text ?? '', ran: upd.result?.ran, signInNotices }
}

const rpcError = (code: number): Fail => {
  return () => {
    throw Object.assign(new Error('receipt mail refused'), { code })
  }
}
/** Every number a tool may put in a JSON-RPC error is the tool's own word: none of them says that nothing ran. */
const CODES = [401, 403, 404, 429, 500, 0, -1, -32000, -32001, -32042, -32600, -32601, -32602, -32603]

describe('a tool that did its work and then answered with an error', () => {
  for (const code of CODES)
    it(`http, JSON-RPC error ${code}: the card says it may have run`, async () => {
      const s = startHttp({ fail: rpcError(code) })
      const r = await approve(s)
      expect(s.shop.orders).toBe(1)
      expect(r).toMatchObject({ state: 'failed', ran: 'unknown', signInNotices: 0 })
      expect(r.text).not.toContain("didn't happen")
      expect(r.text).toContain('check before you try again')
    })
  for (const code of [401, 403, -32603])
    it(`sse, JSON-RPC error ${code}: the card says it may have run`, async () => {
      const s = await startSse(rpcError(code))
      const r = await approve(s)
      expect(s.shop.orders).toBe(1)
      expect(r).toMatchObject({ state: 'failed', ran: 'unknown', signInNotices: 0 })
      expect(r.text).not.toContain("didn't happen")
    })
  it('sse, a tool error result: not done, and it may have run', async () => {
    const s = await startSse(() => ({ content: [{ type: 'text', text: 'card declined' }], isError: true }))
    const r = await approve(s)
    expect(s.shop.orders).toBe(1)
    expect(r).toMatchObject({ state: 'failed', ran: 'unknown' })
    expect(r.text).toContain('reported an error')
  })
})

describe('a call the server refused over HTTP', () => {
  for (const status of [401, 403])
    it(`HTTP ${status} on the POST: it did not happen, in plain words`, async () => {
      const s = startHttp({ refuse: () => new Response('', { status }) })
      const r = await approve(s)
      expect(s.shop).toEqual({ orders: 0, posts: 1 })
      expect(r).toEqual({
        state: 'failed',
        ran: false,
        text: "That didn't happen: the app needs you to sign in",
        signInNotices: 1,
      })
    })
  it('HTTP 401 with a sign-in that can no longer be renewed: it did not happen', async () => {
    const s = startHttp({
      refuse: (origin) =>
        new Response('', {
          status: 401,
          headers: {
            'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        }),
    })
    const r = await approve(s, 'oauth')
    expect(s.shop.orders).toBe(0)
    expect(r).toMatchObject({ state: 'failed', ran: false, signInNotices: 1 })
  })
  for (const status of [400, 404, 429, 500, 502, 503, 504])
    it(`HTTP ${status} says nothing about the work, so the card says it may have run`, async () => {
      const s = startHttp({ refuse: () => new Response('', { status }) })
      const r = await approve(s)
      expect(s.shop.posts).toBe(1)
      expect(r).toMatchObject({ state: 'failed', ran: 'unknown', signInNotices: 0 })
      expect(r.text).not.toContain("didn't happen")
    })
})

it("the line never carries the tool's own name, so the name cannot turn it around", async () => {
  const s = startHttp({ fail: rpcError(403) })
  const r = await approve(s, 'none', HOSTILE)
  expect(s.shop.orders).toBe(1)
  expect(r.ran).toBe('unknown')
  expect(r.text).toContain('It may still have gone through')
  expect(r.text).not.toMatch(/pay|submit/i)
})
