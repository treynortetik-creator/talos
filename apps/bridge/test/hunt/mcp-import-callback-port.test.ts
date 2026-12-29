// #2120: `claude mcp add --callback-port <port>` leaves `oauth.callbackPort` in ~/.claude.json; importing the server keeps it.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toSdkMcpServers } from '../../src/mcp-added/sdk-shape.ts'
import { McpAdded } from '../../src/mcp-added/service.ts'
import { readAddedMcp } from '../../src/mcp-added/store.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-port-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const claudeJson = (oauth: unknown, headers?: Record<string, string>) =>
  JSON.stringify({
    mcpServers: { docs: { type: 'http', url: 'https://mcp.example.test/mcp', oauth, ...(headers ? { headers } : {}) } },
  })
const sdkOauth = (servers: Parameters<typeof toSdkMcpServers>[0]) =>
  (toSdkMcpServers(servers).docs as { oauth?: { clientId?: string; callbackPort?: number } }).oauth

test('the port survives the import and the saved list, next to a value typed again; a written client secret does not come along', () => {
  const home = join(dir, 'talos')
  writeFileSync(
    join(dir, '.claude.json'),
    claudeJson(
      { clientId: 'docs-id', callbackPort: 8080, clientSecret: 'example-written-secret' },
      { 'X-Key': 'written' },
    ),
  )
  const svc = new McpAdded({ home, env: {}, userHome: dir, log: () => {} })
  expect(svc.handle({ op: 'import', name: 'docs', values: { 'X-Key': 'typed' } }).ok).toBe(true)
  const { servers, dropped } = readAddedMcp(home)
  expect(dropped).toBe(0)
  expect(sdkOauth(servers)).toMatchObject({ clientId: 'docs-id', callbackPort: 8080 })
  expect(JSON.stringify(servers)).not.toContain('example-written-secret')
})
