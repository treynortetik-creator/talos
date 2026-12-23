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

function ownSeat(h: string, listed = true) {
  const servers = listed ? [{ name: WORKER_MCP_APP, status: 'connected' }] : []
  const calls: Array<[string, boolean]> = []
  const q = {
    mcpServerStatus: async () => servers,
    toggleMcpServer: async (n: string, on: boolean) => {
      calls.push([n, on])
      if (servers[0]) servers[0].status = on ? 'connected' : 'disabled'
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
  return { seat, servers, calls }
}
const REFUSAL = "talos-app is Talos's own server and stays on: without it Talos cannot reply to you."

it("Talos's own server cannot be switched off with /mcp disable", async () => {
  const h = home()
  const { seat, servers } = ownSeat(h)
  const a = await answerSlash(seat, `/mcp disable ${WORKER_MCP_APP}`, { owner: true })
  expect(a).toEqual({ ok: false, text: REFUSAL })
  expect(servers[0]!.status).toBe('connected')
  expect(readMcpOff(h)).not.toContain(WORKER_MCP_APP)
})

it.each([true, false])(
  "a direct call to the seat's toggle cannot switch Talos's own server off either (reported by the SDK: %p)",
  async (listed) => {
    const h = home()
    const { seat, servers, calls } = ownSeat(h, listed)
    await expect(seat.mcp!.toggle(WORKER_MCP_APP, false)).rejects.toThrow(REFUSAL)
    expect(calls).toEqual([]) // refused before the live session is touched, not after
    if (listed) expect(servers[0]!.status).toBe('connected')
    expect(readMcpOff(h)).toEqual([])
    // switching it on is no harm: a session that has it off can get it back
    if (listed) {
      await seat.mcp!.toggle(WORKER_MCP_APP, true)
      expect(calls).toEqual([[WORKER_MCP_APP, true]])
    }
  },
)

it("Talos's own server is never denied at launch, even from a hand-edited mcp-off.json", () => {
  const h = home()
  writeFileSync(mcpOffPath(h), JSON.stringify({ mcp_off: [WORKER_MCP_APP, 'github'] }))
  expect(readMcpOff(h)).toEqual(['github'])
  expect(() => setMcpOff(h, WORKER_MCP_APP, true)).toThrow("Talos's own server stays on")
  const denied = withMcpOff(
    MCP_ALWAYS_DENIED.map((serverName) => ({ serverName })),
    readMcpOff(h),
  )
  expect(denied).not.toContainEqual({ serverName: WORKER_MCP_APP })
})
