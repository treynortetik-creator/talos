import { expect, it } from 'bun:test'
import { createServer } from 'node:net'
import { connectOnce, type ReachTarget, reachTarget } from '../../src/supervisor/api-reach.ts'

const at = (host: string, port: number, tls: boolean): ReachTarget => ({ host, port, tls })
const host = (env: Record<string, string>) => reachTarget(env)?.host
const direct = at('api.anthropic.com', 443, true)

it('judges the host from the base url, the proxy and the provider, and skips what it cannot judge', () => {
  expect(reachTarget({})).toEqual(direct)
  expect(reachTarget({ ANTHROPIC_BASE_URL: 'https://gateway.example.test:8443/v1' })).toEqual(
    at('gateway.example.test', 8443, true),
  )
  // a proxy: the connection goes to the proxy host, plain for an http proxy and with TLS for an https one
  expect(reachTarget({ HTTPS_PROXY: `http://user:pw${'@'}proxy.example.test:3128` })).toEqual(
    at('proxy.example.test', 3128, false),
  )
  expect(reachTarget({ https_proxy: 'https://proxy.example.test' })).toEqual(at('proxy.example.test', 443, true))
  expect(host({ HTTPS_PROXY: 'http://a.example.test:1', https_proxy: 'http://b.example.test:2' })).toBe(
    'a.example.test',
  )
  // a host the proxy rules leave out is reached directly
  expect(reachTarget({ HTTPS_PROXY: 'http://p.example.test:1', NO_PROXY: 'localhost,.anthropic.com' })).toEqual(direct)
  // cannot be judged: no probe at all
  for (const env of [
    { HTTPS_PROXY: 'socks5://p.example.test:1080' },
    { HTTPS_PROXY: 'not a url' },
    { HTTPS_PROXY: 'proxy.example.test:3128' },
    // HTTP_PROXY without HTTPS_PROXY: which route Main takes cannot be judged
    { HTTP_PROXY: 'http://proxy.example.test:3128' },
    { http_proxy: 'http://proxy.example.test:3128' },
    { ALL_PROXY: 'socks5://p.example.test:1080' },
    { CLAUDE_CODE_USE_BEDROCK: '1' },
    { CLAUDE_CODE_USE_VERTEX: 'true' },
    { CLAUDE_CODE_USE_FOUNDRY: '1' },
    { ANTHROPIC_BASE_URL: 'http://plain.example.test' },
    { ANTHROPIC_BASE_URL: '::' },
  ])
    expect(reachTarget(env)).toBeUndefined()
  // an https proxy beside an http one: the https one is Main's route
  expect(host({ HTTPS_PROXY: 'http://a.example.test:1', HTTP_PROXY: 'http://b.example.test:2' })).toBe('a.example.test')
  // a provider switched off by 0 is not a provider
  expect(reachTarget({ CLAUDE_CODE_USE_BEDROCK: '0' })).toEqual(direct)
})

it('connectOnce reaches a listening port, fails on a closed one and on one that never answers TLS', async () => {
  const server = createServer((s) => s.on('error', () => {}))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  try {
    expect(await connectOnce({ host: '127.0.0.1', port, tls: false }, 2000)).toBe(true)
    // plain TCP server never completes a TLS handshake: the limit turns it into false
    expect(await connectOnce({ host: '127.0.0.1', port, tls: true }, 100)).toBe(false)
  } finally {
    server.close()
  }
  expect(await connectOnce({ host: '127.0.0.1', port, tls: false }, 2000)).toBe(false)
})
