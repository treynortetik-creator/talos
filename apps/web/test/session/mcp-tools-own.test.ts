// #1703 / #1887: Talos's own server is not a tool the owner can switch off, but it stays in the list so a failure shows.
import { expect, it } from 'vitest'
import { groupMcpServers } from '../../src/features/session/mcpTools.logic.ts'

it("Talos's own server stays in the own group, read-only, so a failed one can be seen", () => {
  const g = groupMcpServers([
    { name: 'talos-app', status: 'failed' },
    { name: 'github', status: 'connected' },
  ] as never)
  expect(g.own.map((s) => s.name)).toEqual(['github', 'talos-app'])
  expect(g.account).toEqual([])
})
