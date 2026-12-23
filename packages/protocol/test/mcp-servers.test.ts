// The tool-server list of an SDK Main (mcp-servers.ts): the schema, the frame's place in the tables, and the words and groups the
// app draws from it.
import { describe, expect, it } from 'vitest'
import { McpServerList, mcpServersFromSdk } from '../src/index.ts'

describe('mcpServersFromSdk', () => {
  it('keeps name, status, scope and the tool count; reads a strange status as failed; skips what is no server', () => {
    const got = mcpServersFromSdk([
      { name: 'a', status: 'connected', scope: 'user', tools: [{ name: 't1' }, { name: 't2' }], serverInfo: { x: 1 } },
      { name: 'b', status: 'something-new' },
      { name: '', status: 'connected' },
      null,
      'x',
    ])
    expect(got).toEqual([
      { name: 'a', status: 'connected', scope: 'user', tools: 2 },
      { name: 'b', status: 'failed' },
    ])
    expect(McpServerList.safeParse(got).success).toBe(true)
    expect(mcpServersFromSdk('nope')).toEqual([])
  })
})
