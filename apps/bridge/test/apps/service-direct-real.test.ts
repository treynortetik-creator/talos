// What an approved bridge card says when the app's server fails the call (#2282), through the real connector and the real MCP
// SDK on loopback: only the wire decides whether the server refused the call or had it, so a scripted connector cannot show it.
import { afterEach, expect, it } from 'bun:test'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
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
const TOOLS = [catalogTool('submit_order', ['app']), catalogTool('show_widget', ['model', 'app'])]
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
  const web = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const u = new URL(req.url)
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

/** The owner taps the app's button and approves the card: how the card ends, and the notices Talos posted. */
async function approve(s: ReturnType<typeof startHttp>) {
  const a = await mkApps({
    connector: realDirectConnector,
    fx: { tools: TOOLS, direct: { type: s.type, config_fingerprint: 'a'.repeat(64), auth: 'none' }, ownerDirect: true },
  })
  cleanups.push(() => a.h.stop())
  const id = serverIdOf('probe', 'local')
  await a.sec.secrets.saveConfig(id, { type: s.type, url: s.url })
  const v = await a.showView()
  const f = await a.call(v.viewId, 'submit_order', {})
  const card = await a.cardFor(f.request_id)
  await a.resolve(card, 'primary')
  const upd = await a.h.relay.expectFrame(
    'card.update',
    (u) => u.card_id === card.id && (u.state === 'failed' || u.state === 'done'),
    { direction: 'from_bridge' },
  )
  return upd.result?.ran
}

it('RPC error 401 after the order leaves the outcome unknown', async () => {
  const s = startHttp({
    fail: () => {
      throw Object.assign(new Error('receipt mail refused'), { code: 401 })
    },
  })
  expect(await approve(s)).toBe('unknown')
  expect(s.shop.orders).toBe(1)
})
it('HTTP 401 before the order means nothing ran', async () => {
  const s = startHttp({ refuse: () => new Response('', { status: 401 }) })
  expect(await approve(s)).toBe(false)
  expect(s.shop.orders).toBe(0)
})
