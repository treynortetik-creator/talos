import { afterEach, expect, it } from 'bun:test'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { t } from '@talos-app/testkit'
import { DirectTimeoutError, realDirectConnector } from '../../src/apps/direct.ts'
import { TalosOAuthProvider } from '../../src/apps/direct-oauth.ts'
import { serverIdOf } from '../../src/apps/keychain.ts'
import { memSecrets } from './helpers.ts'

const cleanups: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

const LIMIT_MS = t(100)
const LATE_MS = t(250)
const LONG_MS = t(20_000)
const OAUTH = {
  client_info: { client_id: 'c' },
  tokens: { access_token: 'old', token_type: 'Bearer', refresh_token: 'r0' },
} as never

type Shop = { url: string; ran: number; posts: number }
const status = (res: ServerResponse, code: number, headers: Record<string, string> = {}) => {
  res.writeHead(code, headers)
  res.end()
}

async function open(redirect: boolean) {
  const shop: Shop = { url: '', ran: 0, posts: 0 }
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
        return json({ access_token: 'new', token_type: 'Bearer', refresh_token: 'r1' })
      }
      if (req.method !== 'POST') return status(res, 405)
      const m = JSON.parse(body)
      if (m.id === undefined) return status(res, 202)
      const reply = (result: unknown) => {
        return json({ jsonrpc: '2.0', id: m.id, result })
      }
      if (m.method === 'initialize') {
        return reply({
          protocolVersion: m.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'x', version: '1' },
        })
      }
      if (m.method === 'tools/list') return reply({ tools: [] })
      if (++shop.posts === 1) {
        if (!redirect) return status(res, 401)
        await Bun.sleep(LATE_MS)
        return status(res, 307, { location: '/mcp?again=1' })
      }
      shop.ran++
      reply({ content: [{ type: 'text', text: 'ok' }] })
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

for (const redirect of [false, true]) {
  it(
    `an order timed out during ${redirect ? 'a redirect' : 'refresh'} only runs on fresh approval`,
    async () => {
      const shop = await open(redirect)
      const { secrets } = memSecrets()
      const id = serverIdOf('probe', 'local')
      await secrets.saveOauth(id, OAUTH)
      const provider = new TalosOAuthProvider(secrets, id, 'http://127.0.0.1:9/callback')
      const s = await realDirectConnector.connect({ type: 'http', url: shop.url }, { kind: 'oauth', provider })
      cleanups.push(() => s.close())
      await expect(s.callTool('submit_order', {}, LIMIT_MS)).rejects.toBeInstanceOf(DirectTimeoutError)
      await Bun.sleep(LATE_MS + t(150))
      expect(shop.ran).toBe(0)
      expect(shop.posts).toBe(1)
      await s.callTool('submit_order', {}, LONG_MS)
      expect(shop.ran).toBe(1)
    },
    t(30000),
  )
}
