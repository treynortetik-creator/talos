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
import { answerSlash, type SlashSeat } from '../../src/sdk-thread/slash.ts'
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
  test('no list leaves the launch as it was', () => {
    expect(withAddedMcp(home, { 'talos-app': TALOS })).toEqual({ 'talos-app': TALOS })
    expect(withAddedMcp(home, undefined)).toEqual({})
  })
})

describe('the live set', () => {
  test("Main's hook sends through the query's own setter with the launch's set, and does nothing without a query", async () => {
    const r = rig()
    // what the launch handed over, added tools included: the hook keeps only talos-app from it
    store([notes])
    r.sync.started({
      'talos-app': TALOS,
      'example-notes': withAddedMcp(home, undefined)['example-notes'] as McpServerConfig,
    })
    r.sync.tickFor(null, () => true)
    store([notes, files])
    r.sync.tickFor(r.child, () => true)
    await new Promise((done) => setImmediate(done))
    expect(r.child.mcpSets).toHaveLength(1)
    expect(Object.keys(r.child.mcpSets[0] ?? {}).sort()).toEqual(['example-files', 'example-notes', 'talos-app'])
    expect(r.child.mcpSets[0]?.['talos-app']).toBe(TALOS)
  })

  test('a change in the list is set once, with talos-app still in it, and an unchanged list sets nothing', async () => {
    const r = rig()
    r.sync.started(r.base)
    await r.sync.tick(r.set, r.base, () => true)
    expect(r.child.mcpSets).toHaveLength(0)
    store([notes])
    await r.sync.tick(r.set, r.base, () => true)
    await r.sync.tick(r.set, r.base, () => true)
    expect(r.child.mcpSets).toHaveLength(1)
    expect(Object.keys(r.child.mcpSets[0] ?? {}).sort()).toEqual(['example-notes', 'talos-app'])
    store([])
    await r.sync.tick(r.set, r.base, () => true)
    expect(Object.keys(r.child.mcpSets[1] ?? {})).toEqual(['talos-app'])
  })

  test('a failed server is logged and told by name, never with its header or the error text', async () => {
    const r = rig({ setMcpServers: { errors: { 'example-notes': `connect failed with Bearer ${SECRET}` } } })
    r.sync.started(r.base)
    store([notes, files])
    await r.sync.tick(r.set, r.base, () => true)
    expect(r.audits).toEqual([['main_added_mcp', { servers: 'example-notes,example-files', failed: 'example-notes' }]])
    expect(r.said).toEqual(['Main could not start these tools: example-notes. Check them under Add a tool.'])
    expect(JSON.stringify([r.audits, r.said])).not.toContain(SECRET)
  })

  test('a call that throws counts every added tool as failed, and its message stays out of the log', async () => {
    const r = rig({ setMcpServers: 'throw' })
    r.sync.started(r.base)
    store([notes])
    await r.sync.tick(r.set, r.base, () => true)
    expect(r.audits.map((a) => a[0])).toEqual(['main_added_mcp_call_failed', 'main_added_mcp'])
    expect(r.said[0]).toContain('example-notes')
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

  test('a query that is no longer Main’s hears nothing', async () => {
    const r = rig()
    r.sync.started({})
    store([notes])
    await r.sync.tick(r.set, r.base, () => false)
    expect(r.said).toEqual([])
    expect(r.audits).toEqual([])
  })

  test('with no talos-app in the base (the lock’s file) nothing is set live; a change after the start is told once, and a restart sees it', async () => {
    store([files])
    const r = rig() // the list as Main's launch read it
    await r.sync.tick(r.set, undefined, () => true)
    await r.sync.tick(r.set, {}, () => true)
    expect(r.said).toEqual([])
    store([files, notes])
    await r.sync.tick(r.set, undefined, () => true)
    await r.sync.tick(r.set, undefined, () => true)
    expect(r.said).toEqual([
      'Main reads its tools when it starts: a tool you added or removed shows up there after Main restarts.',
    ])
    expect(r.audits).toEqual([['main_added_mcp_waits', undefined]])
    expect(r.child.mcpSets).toHaveLength(0)
    expect(JSON.stringify([r.audits, r.said])).not.toContain(SECRET)
    await r.sync.tick(undefined, r.base, () => true)
    expect(r.said).toHaveLength(1)
    store([files])
    await r.sync.tick(r.set, undefined, () => true)
    expect(r.said).toHaveLength(1) // back to what the launch read: nothing to say
  })
})

describe('add a web address tool, see it in /mcp', () => {
  const bare: McpAddedServerT = {
    name: 'example-linear',
    type: 'http',
    url: 'https://tools.example.test/linear',
    headers: {},
  }
  const seatOf = (r: ReturnType<typeof rig>) =>
    ({
      state: 'running',
      mcp: {
        status: () => r.child.mcpServerStatus(),
        toggle: (n: string, on: boolean) => r.child.toggleMcpServer(n, on),
      },
    }) as unknown as SlashSeat

  test('Talos sends it, and the query lists it as needing sign-in (the sign-in itself is the sign-in work’s)', async () => {
    const r = rig()
    r.sync.started(r.base)
    store([bare])
    await r.sync.tick(r.set, r.base, () => true)
    expect(Object.keys(r.child.mcpSets[0] ?? {}).sort()).toEqual(['example-linear', 'talos-app'])
    expect(await r.child.mcpServerStatus()).toEqual([{ name: 'example-linear', status: 'needs-auth' }])
    const text = (await answerSlash(seatOf(r), '/mcp')).text
    expect(text).toContain('example-linear')
    expect(text).toContain('needs-auth')
  })

  test('removing a tool drops it from the query’s status, and the others stay', async () => {
    const r = rig()
    r.sync.started(r.base)
    store([bare, files])
    await r.sync.tick(r.set, r.base, () => true)
    expect((await r.child.mcpServerStatus()).map((m) => m.name)).toEqual(['example-linear', 'example-files'])
    store([files])
    await r.sync.tick(r.set, r.base, () => true)
    expect(Object.keys(r.child.mcpSets[1] ?? {}).sort()).toEqual(['example-files', 'talos-app'])
    expect((await r.child.mcpServerStatus()).map((m) => m.name)).toEqual(['example-files'])
    store([])
    await r.sync.tick(r.set, r.base, () => true)
    expect(await r.child.mcpServerStatus()).toEqual([])
  })
})
