// The names the web shows plain words for (TALOS_TOOL_NAMES) are exactly the tools the bridge registers (#1782).
import { describe, expect, test } from 'bun:test'
import { McpAddedName, TALOS_TOOL_NAMES } from '@talos-app/protocol'
import { TOOL_RECORDS } from '../src/tools/table.ts'

describe('the shared list of Talos tool names', () => {
  test('equals the names in the bridge tool table', () => {
    expect([...TALOS_TOOL_NAMES].sort()).toEqual(TOOL_RECORDS.map((t) => t.name).sort())
  })
  test('an added MCP server can never take the talos-app prefix', () => {
    expect(McpAddedName.safeParse('talos-app').success).toBe(false)
    expect(McpAddedName.safeParse('Talos-App').success).toBe(false)
  })
})
