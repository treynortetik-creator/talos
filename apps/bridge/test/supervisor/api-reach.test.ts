import { expect, it } from 'bun:test'
import { type ReachTarget, reachTarget } from '../../src/supervisor/api-reach.ts'

const at = (host: string, port: number, tls: boolean): ReachTarget => ({ host, port, tls })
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
  expect(reachTarget({ HTTPS_PROXY: 'http://proxy.example.test', NO_PROXY: '.anthropic.com' })).toEqual(direct)
  expect(reachTarget({ CLAUDE_CODE_USE_BEDROCK: '1' })).toBeUndefined()
})
