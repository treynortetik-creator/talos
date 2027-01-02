// #1703: Talos's own MCP server cannot be switched off: every session would start without Talos's tools and could not reply.
import { expect, it } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { MCP_ALWAYS_DENIED, WORKER_MCP_APP } from '@talos-app/protocol'
import { mcpOffPath, readMcpOff, setMcpOff, withMcpOff } from '../../src/mcp-off.ts'
import { testTempDir } from '../temp-dirs.ts'

it("Talos's own server is never denied at launch, even from a hand-edited mcp-off.json", () => {
  const h = testTempDir('talos-own-off-')
  writeFileSync(mcpOffPath(h), JSON.stringify({ mcp_off: [WORKER_MCP_APP, 'github'] }))
  expect(readMcpOff(h)).toEqual(['github'])
  expect(() => setMcpOff(h, WORKER_MCP_APP, true)).toThrow("Talos's own server stays on")
  const denied = withMcpOff(
    MCP_ALWAYS_DENIED.map((serverName) => ({ serverName })),
    readMcpOff(h),
  )
  expect(denied).not.toContainEqual({ serverName: WORKER_MCP_APP })
})
