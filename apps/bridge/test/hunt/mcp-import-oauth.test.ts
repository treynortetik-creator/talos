import { expect, test } from 'bun:test'
import { parseClaudeJson } from '../../src/mcp-added/import.ts'
import { toSdkMcpServers } from '../../src/mcp-added/sdk-shape.ts'

const one = (oauth: unknown) =>
  parseClaudeJson(JSON.stringify({ mcpServers: { slack: { type: 'http', url: 'https://mcp.slack.com/mcp', oauth } } }))

test('importing a Claude server added with --client-id keeps its pre-registered OAuth client', () => {
  const { found } = one({ clientId: 'abc123' })
  expect(found).toHaveLength(1)
  const server = found[0]!.server
  expect(server.type).toBe('http')
  expect(server.type === 'http' ? server.oauth?.client_id : undefined).toBe('abc123')
  expect((toSdkMcpServers([server]).slack as { oauth?: { clientId?: string } }).oauth?.clientId).toBe('abc123')
})

test('an imported OAuth client never brings a written client secret, and a bad oauth value is ignored', () => {
  const s = one({ clientId: 'abc123', clientSecret: 'topsecret' }).found[0]!.server
  expect(JSON.stringify(s)).not.toContain('topsecret')
  for (const bad of ['x', { clientId: '' }, { clientId: 5 }, {}]) {
    const f = one(bad).found
    expect(f).toHaveLength(1)
    expect(f[0]!.server.type === 'http' ? f[0]!.server.oauth : 1).toBeUndefined()
  }
})
