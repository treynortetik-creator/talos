// The tools added from the app, on SDK Main (supervisor/main-added-mcp.ts): the set carried at start, the live set when the list
// changes (through a fake SDK query), a call that never answers (a fake clock, so no real wait), and a failure that is logged by name only.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import type { McpAddedServerT } from '@talos-app/protocol'
import { fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { addedMcpPath } from '../../src/mcp-added/store.ts'
import {
  ADDED_MCP_TIMEOUT_MS,
  AddedMcpSync,
  baseMcpServers,
  withAddedMcp,
} from '../../src/supervisor/main-added-mcp.ts'

const SECRET = 'sk' + '-example-not-a-real-token-12345'
const notes: McpAddedServerT = {
  name: 'example-notes',
  type: 'http',
  url: 'https://tools.example.test/mcp',
  headers: { Authorization: `Bearer ${SECRET}` },
}
const files: McpAddedServerT = {
  name: 'example-files',
  type: 'stdio',
  command: 'npx',
  args: ['-y', 'example-files-server'],
  env: {},
}
const TALOS = {
  type: 'sdk',
  name: 'talos-app',
  instance: { not: 'serialisable', self: undefined },
} as unknown as McpServerConfig

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mainadded-'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))
const store = (servers: McpAddedServerT[]) => writeFileSync(addedMcpPath(home), JSON.stringify({ v: 1, servers }))

function rig(
  o: {
    setMcpServers?: Parameters<typeof fakeSdkQuery>[0] extends infer T
      ? T extends { setMcpServers?: infer S }
        ? S
        : never
      : never
  } = {},
) {
  const clock = fakeClock()
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const said: string[] = []
  const sync = new AddedMcpSync({ home, clock, audit: (e, f) => audits.push([e, f]), say: (t) => said.push(t) })
  const sdk = fakeSdkQuery(o.setMcpServers ? { setMcpServers: o.setMcpServers } : {})
  const child = sdk.queryFn({ prompt: (async function* () {})(), options: {} })
  const base = baseMcpServers(home, { 'talos-app': TALOS })
  return { clock, audits, said, sync, child, base, set: child.setMcpServers.bind(child) }
}

describe('what Main starts with', () => {
  test('the added tools join talos-app; talos-app keeps its own entry whatever the list says', () => {
    store([notes, files, { ...files, name: 'talos-app' } as McpAddedServerT])
    const out = withAddedMcp(home, { 'talos-app': TALOS })
    expect(Object.keys(out).sort()).toEqual(['example-files', 'example-notes', 'talos-app'])
    expect(out['talos-app']).toBe(TALOS)
  })
})

describe('the live set', () => {
  test('a failed server is logged and told by name, never with its header or the error text', async () => {
    const r = rig({ setMcpServers: { errors: { 'example-notes': `connect failed with Bearer ${SECRET}` } } })
    r.sync.started(r.base)
    store([notes, files])
    await r.sync.tick(r.set, r.base, () => true)
    expect(r.audits).toEqual([['main_added_mcp', { servers: 'example-notes,example-files', failed: 'example-notes' }]])
    expect(r.said).toEqual(['Main could not start these tools: example-notes. Check them under Add a tool.'])
    expect(JSON.stringify([r.audits, r.said])).not.toContain(SECRET)
  })

  test('a call that never answers ends at the timeout, is said, and does not hold the next tick', async () => {
    const r = rig({ setMcpServers: 'hang' })
    r.sync.started(r.base)
    store([notes])
    const running = r.sync.tick(r.set, r.base, () => true)
    // a second tick while the first is still waiting does not start a second call
    await r.sync.tick(r.set, r.base, () => true)
    expect(r.child.mcpSets).toHaveLength(1)
    r.clock.advance(ADDED_MCP_TIMEOUT_MS - 1)
    expect(r.said).toEqual([])
    r.clock.advance(1)
    await running
    expect(r.audits[0]).toEqual(['main_added_mcp_call_failed', { why: 'timeout' }])
    expect(r.said[0]).toContain('example-notes')
    // that change is not tried again every tick; the next change is
    await r.sync.tick(r.set, r.base, () => true)
    expect(r.child.mcpSets).toHaveLength(1)
    store([notes, files])
    const next = r.sync.tick(r.set, r.base, () => true)
    r.clock.advance(ADDED_MCP_TIMEOUT_MS)
    await next
    expect(r.child.mcpSets).toHaveLength(2)
  })
})
