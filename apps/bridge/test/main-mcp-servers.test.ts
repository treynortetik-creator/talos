// The tool servers of an SDK Main, host to app: the file the host writes, what the bridge sends from it, and the real bridge sending the
// frame only to a relay that lists mcp-servers/1.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MCP_SERVERS_FEATURE, MCP_SERVERS_HEARTBEAT_MS, parseFrame } from '@talos-app/protocol'
import { MAIN_LIVE_FILE } from '../src/main-wake.ts'
import {
  MAIN_MCP_SERVERS_FILE,
  McpServersSender,
  readMainMcpServers,
  writeMainMcpServers,
} from '../src/session/main-mcp-servers.ts'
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

describe('the host file', () => {
  test('is read back for its own session only', () => {
    const h = home()
    expect(writeMainMcpServers(h, 'sess-a', 1000, servers)).toBe(true)
    expect(readMainMcpServers(h, 'sess-a')).toEqual(servers)
    expect(readMainMcpServers(h, 'sess-b')).toBeUndefined()
  })
  test('a damaged or unfit file reads as nothing', () => {
    const h = home()
    mkdirSync(join(h, 'run'), { recursive: true })
    writeFileSync(join(h, MAIN_MCP_SERVERS_FILE), '{not json')
    expect(readMainMcpServers(h, 's')).toBeUndefined()
    writeFileSync(
      join(h, MAIN_MCP_SERVERS_FILE),
      JSON.stringify({ v: 1, session: 's', servers: [{ name: 'x', status: 'odd' }] }),
    )
    expect(readMainMcpServers(h, 's')).toBeUndefined()
  })
})

describe('McpServersSender', () => {
  test('sends a change, stays quiet while it is the same, repeats at the beat, and says empty once when Main goes', () => {
    const h = home()
    const s = new McpServersSender(h)
    expect(s.poll('s', 0)).toBeUndefined() // no file yet
    writeMainMcpServers(h, 's', 0, servers)
    expect(s.poll('s', 10)).toEqual(servers)
    expect(s.poll('s', 20)).toBeUndefined()
    expect(s.poll('s', 10 + MCP_SERVERS_HEARTBEAT_MS)).toEqual(servers)
    writeMainMcpServers(h, 's', 0, [{ name: 'notes', status: 'disabled', scope: 'user' }])
    expect(s.poll('s', 30_000)).toEqual([{ name: 'notes', status: 'disabled', scope: 'user' }])
    expect(s.poll(undefined, 31_000)).toEqual([])
    expect(s.poll(undefined, 32_000)).toBeUndefined()
  })
  test('a new relay connection sends again at the next poll', () => {
    const h = home()
    const s = new McpServersSender(h)
    writeMainMcpServers(h, 's', 0, servers)
    s.poll('s', 0)
    s.reset()
    expect(s.poll('s', 1)).toEqual(servers)
  })
})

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

  test('a relay without it never gets one', async () => {
    h = await startHarness({ relay: { relayFeatures: ['schedules/1'] } })
    live(h, 'sess-a')
    h.bridge.optionCTick()
    // timing-ok: a negative window; the frame must not arrive at all
    await Bun.sleep(300)
    expect(h.relay.rec.frames.some((r) => r.frame.type === 'session.mcp_servers')).toBe(false)
  })
})
