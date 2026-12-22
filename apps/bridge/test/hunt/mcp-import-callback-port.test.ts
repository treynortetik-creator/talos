// #2120: `claude mcp add --callback-port <port>` leaves `oauth.callbackPort` in ~/.claude.json; importing the server keeps it.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseClaudeJson } from '../../src/mcp-added/import.ts'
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

test('an imported callback port reaches the SDK server shape, with or without a client id', () => {
  for (const oauth of [{ callbackPort: 8080 }, { clientId: 'abc123', callbackPort: 8080 }]) {
    const { found, leftOut } = parseClaudeJson(claudeJson(oauth))
    expect(leftOut).toBe(0)
    expect(sdkOauth(found.map((f) => f.server))?.callbackPort).toBe(8080)
  }
})

test('the first and last port are kept', () => {
  for (const callbackPort of [1, 65535])
    expect(sdkOauth(parseClaudeJson(claudeJson({ callbackPort })).found.map((f) => f.server))).toEqual({ callbackPort })
})

test('a port that is not a whole number from 1 to 65535 is ignored and the server still imports', () => {
  for (const callbackPort of [0, -1, 65536, 80.5, 1e30, '8080', '', null, true, [8080], {}]) {
    const { found, leftOut } = parseClaudeJson(claudeJson({ callbackPort }))
    expect(leftOut).toBe(0)
    expect(found).toHaveLength(1)
    expect(sdkOauth(found.map((f) => f.server))).toBeUndefined()
  }
  for (const oauth of [undefined, null, 'x', [], {}]) expect(parseClaudeJson(claudeJson(oauth)).found).toHaveLength(1)
})

test('the port survives the import and the saved list, next to a value typed again; a written client secret does not come along', () => {
  const home = join(dir, 'talos')
  writeFileSync(
    join(dir, '.claude.json'),
    claudeJson({ callbackPort: 8080, clientSecret: 'example-written-secret' }, { 'X-Key': 'written' }),
  )
  const svc = new McpAdded({ home, env: {}, userHome: dir, log: () => {} })
  expect(svc.handle({ op: 'import', name: 'docs', values: { 'X-Key': 'typed' } }).ok).toBe(true)
  const { servers, dropped } = readAddedMcp(home)
  expect(dropped).toBe(0)
  expect(sdkOauth(servers)?.callbackPort).toBe(8080)
  expect(JSON.stringify(servers)).not.toContain('example-written-secret')
})
