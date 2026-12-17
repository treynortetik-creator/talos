// #1703: Talos's own MCP server cannot be switched off: every session would start without Talos's tools and could not reply.
import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MCP_ALWAYS_DENIED, WORKER_MCP_APP } from '@talos-app/protocol'
import { mcpOffPath, readMcpOff, setMcpOff, withMcpOff } from '../../src/mcp-off.ts'
import { answerSlash, slashSeat } from '../../src/sdk-thread/slash.ts'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
const home = () => {
  const h = mkdtempSync(join(tmpdir(), 'talos-own-off-'))
  roots.push(h)
  return h
}

it("Talos's own server cannot be switched off with /mcp disable", async () => {
  const h = home()
  const servers = [{ name: WORKER_MCP_APP, status: 'connected' }]
  const q = {
    mcpServerStatus: async () => servers,
    toggleMcpServer: async (_n: string, on: boolean) => {
      servers[0]!.status = on ? 'connected' : 'disabled'
    },
    reconnectMcpServer: async () => {},
    mcpClearAuth: async () => {},
  }
  const seat = slashSeat(
    { id: 't1', state: 'idle', initCommands: [], q },
    (p) => p,
    () => true,
    undefined,
    undefined,
    {
      keepToggle: (n, on) => setMcpOff(h, n, !on),
      home: h,
    },
  )
  const a = await answerSlash(seat, `/mcp disable ${WORKER_MCP_APP}`, { owner: true })
  expect(a?.ok).toBe(false)
  expect(servers[0]!.status).toBe('connected')
  expect(readMcpOff(h)).not.toContain(WORKER_MCP_APP)
})

it("Talos's own server is never denied at launch, even from a hand-edited mcp-off.json", () => {
  const h = home()
  writeFileSync(mcpOffPath(h), JSON.stringify({ mcp_off: [WORKER_MCP_APP, 'github'] }))
  expect(readMcpOff(h)).toEqual(['github'])
  expect(() => setMcpOff(h, WORKER_MCP_APP, true)).toThrow()
  const denied = withMcpOff(
    MCP_ALWAYS_DENIED.map((serverName) => ({ serverName })),
    readMcpOff(h),
  )
  expect(denied).not.toContainEqual({ serverName: WORKER_MCP_APP })
})
