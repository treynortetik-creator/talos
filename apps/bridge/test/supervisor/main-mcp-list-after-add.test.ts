// A tool added from the app reaches SDK Main's live session (supervisor/main-added-mcp.ts); the list the Tools tab shows
// (supervisor/main-sdk-mcp-list.ts) must follow at once, not a minute later (#1619).
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import type { McpAddedServerT } from '@talos-app/protocol'
import { fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { addedMcpPath } from '../../src/mcp-added/store.ts'
import type { SdkQuery } from '../../src/sdk-thread/port.ts'
import { readMainMcpServers } from '../../src/session/main-mcp-servers.ts'
import { AddedMcpSync } from '../../src/supervisor/main-added-mcp.ts'
import { MainMcpList } from '../../src/supervisor/main-sdk-mcp-list.ts'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mcplist-'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))
const store = (servers: McpAddedServerT[]) => writeFileSync(addedMcpPath(home), JSON.stringify({ v: 1, servers }))

test('a second tool added right after the first is in the published list once the live set took it', async () => {
  const sdk = fakeSdkQuery({})
  const child = sdk.queryFn({ prompt: (async function* () {})(), options: {} })
  const active = child as unknown as SdkQuery
  let wall = 1_000_000
  const sync = new AddedMcpSync({ home, clock: fakeClock(), audit: () => {} })
  const list = new MainMcpList({
    home: () => home,
    session: () => 's1',
    wallMs: () => wall,
    current: () => active,
    applied: () => sync.applyCount,
  })
  const base = { 'talos-app': { type: 'sdk', name: 'talos-app', instance: {} } } as unknown as Record<
    string,
    McpServerConfig
  >
  sync.started(base)
  // the list is read at init, and again only now and then
  await list.publish(active)
  expect(readMainMcpServers(home, 's1')?.map((s) => s.name)).toEqual([])

  store([{ name: 'e2e-stdio', type: 'stdio', command: 'x', args: [], env: {} }])
  await sync.tick(child.setMcpServers.bind(child), base, () => true)
  wall += 5_000 // a few seconds later, well inside the 60 s between reads
  list.tick(active)
  await new Promise((r) => setTimeout(r, 20))
  expect(readMainMcpServers(home, 's1')?.map((s) => s.name)).toContain('e2e-stdio')

  store([
    { name: 'e2e-stdio', type: 'stdio', command: 'x', args: [], env: {} },
    { name: 'e2e-http', type: 'http', url: 'https://tools.example.test/mcp', headers: {} },
  ])
  await sync.tick(child.setMcpServers.bind(child), base, () => true)
  wall += 5_000
  list.tick(active)
  await new Promise((r) => setTimeout(r, 20))
  expect(readMainMcpServers(home, 's1')?.map((s) => s.name)).toContain('e2e-http')
})
