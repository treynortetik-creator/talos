// The tool servers of an SDK Main, host to app: the file the host writes, what the bridge sends from it, and the real bridge sending the
// frame only to a relay that lists mcp-servers/1.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MCP_SERVERS_FEATURE, parseFrame } from '@talos-app/protocol'
import { MAIN_LIVE_FILE } from '../src/main-wake.ts'
import { writeMainMcpServers } from '../src/session/main-mcp-servers.ts'
import { startHarness } from './helpers.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const home = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-mcpfile-'))
  dirs.push(d)
  return d
}
const servers = [
  { name: 'notes', status: 'connected' as const, scope: 'user', tools: 2 },
  { name: 'calendar', status: 'needs-auth' as const, scope: 'user' },
]

describe('through the real bridge', () => {
  let h: Awaited<ReturnType<typeof startHarness>> | undefined
  afterEach(async () => {
    await h?.stop()
    h = undefined
  })
  const live = (hh: NonNullable<typeof h>, session: string) => {
    hh.bridge.ctx.env.mainSdk = true
    mkdirSync(join(hh.home, 'run'), { recursive: true })
    writeFileSync(join(hh.home, MAIN_LIVE_FILE), JSON.stringify({ pid: 1, at: Date.now(), session }))
    writeMainMcpServers(hh.home, session, Date.now(), servers)
  }

  test('a relay with mcp-servers/1 gets the list the host wrote, and it parses', async () => {
    h = await startHarness({ relay: { relayFeatures: ['schedules/1', MCP_SERVERS_FEATURE] } })
    live(h, 'sess-a')
    h.bridge.optionCTick()
    const f = await h.relay.expectFrame('session.mcp_servers', () => true, { direction: 'from_bridge' })
    expect(parseFrame(f, { direction: 'bridge_to_relay' }).ok).toBe(true)
    expect(f.servers).toEqual(servers)
  })
})
