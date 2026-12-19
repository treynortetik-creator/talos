// The words and the decisions of a start that leaves hung MCP servers out (src/sdk-thread/mcp-stall.ts, #1662).
import { expect, it } from 'bun:test'
import { NYX_SERVER } from '../../src/nyx-agents/entry.ts'
import {
  mcpDroppedLine,
  STALL_FAILED_DETAIL,
  safeMcpName,
  stallStep,
  TALOS_OWNED,
  userMcpServers,
} from '../../src/sdk-thread/mcp-stall.ts'

const END =
  "where it is defined (the agent folder's or thread folder's .mcp.json, your Claude user settings, or its plugin), or take it off this thread's tool list. Talos tries it again the next time this thread's session starts."

it('says one server in one sentence', () => {
  expect(mcpDroppedLine('Aria', ['bad'])).toBe(
    `Aria started without the MCP server "bad": it did not finish connecting within a minute, twice. Fix or remove it ${END}`,
  )
})

it('says several servers with the honest reason: it cannot tell which one hung', () => {
  expect(mcpDroppedLine('Aria', ['a', 'b', 'c'])).toBe(
    `Aria started without its MCP servers "a", "b" and "c": the session did not finish connecting them within a minute, twice, and Talos cannot tell which one hung, so all were left out. Fix or remove the broken one ${END}`,
  )
  expect(mcpDroppedLine('Aria', ['a', 'b'])).toContain('"a" and "b":')
})

it('names at most five servers, then counts the rest', () => {
  const line = mcpDroppedLine('Aria', ['a', 'b', 'c', 'd', 'e', 'f', 'g'])
  expect(line).toContain('"a", "b", "c", "d", "e" and 2 more:')
  expect(line).not.toContain('"f"')
  expect(mcpDroppedLine('Aria', ['a', 'b', 'c', 'd', 'e', 'f'])).toContain('"e" and 1 more:')
  expect(mcpDroppedLine('Aria', ['a', 'b', 'c', 'd', 'e'])).toContain('"d" and "e":')
})

it('cleans a name: control characters out, at most 80 characters, never empty', () => {
  expect(safeMcpName('a\nb\u0007c‮d​e')).toBe('abcde')
  expect(safeMcpName('x'.repeat(300))).toHaveLength(80)
  expect(safeMcpName('\n\t')).toBe('(unnamed)')
  expect(mcpDroppedLine('Aria', ['evil\n"x'])).not.toContain('\n')
})

it('says Talos’s own notes tools without blame, and never as the owner’s server', () => {
  expect(mcpDroppedLine('Aria', ['talos-nyx'])).toBe(
    'Aria started without Talos\'s own notes tools ("talos-nyx"): they did not finish connecting within a minute, twice. Talos tries them again the next time this thread\'s session starts.',
  )
})

it('names only the owner’s servers when both kinds were dropped, plus one clause', () => {
  const one = mcpDroppedLine('Aria', ['talos-nyx', 'bad'])
  expect(one).toBe(`${mcpDroppedLine('Aria', ['bad'])} Talos's own notes tools were left out too.`)
  const two = mcpDroppedLine('Aria', ['a', 'talos-nyx', 'b'])
  expect(two).toContain('"a" and "b":')
  expect(two).not.toContain('talos-nyx')
  expect(two.endsWith(" Talos's own notes tools were left out too.")).toBe(true)
  expect(TALOS_OWNED.has('talos-app')).toBe(true)
  expect(TALOS_OWNED.has(NYX_SERVER)).toBe(true)
})

it('cannot be made to fake a name or a link: quotes and markup become a question mark', () => {
  expect(safeMcpName('x" and "y')).toBe('x? and ?y')
  expect(safeMcpName('[fix](https://e)')).toBe('?fix??https://e?')
  expect(safeMcpName('plugin:zoom:zoom-mcp_1.2@v/x+y')).toBe('plugin:zoom:zoom-mcp_1.2@v/x+y')
  expect(mcpDroppedLine('Aria', ['x" and "y'])).toContain('"x? and ?y"')
})

it('reads the keys of the file and never a value', () => {
  const file = JSON.stringify({ mcpServers: { 'talos-app': { command: 'x' }, a: { env: { T: 'sk-1' } }, b: {} } })
  const seen: string[] = []
  const names = userMcpServers({ extraArgs: { 'mcp-config': '/h/mcp.json' } }, (p) => {
    seen.push(p)
    return file
  })
  expect(names).toEqual(['a', 'b'])
  expect(seen).toEqual(['/h/mcp.json'])
  expect(JSON.stringify(names)).not.toContain('sk-1')
})

it('finds no servers in a file that is missing, broken or has no table', () => {
  const read = (t: string | null) => userMcpServers({ extraArgs: { 'mcp-config': '/f' } }, () => t)
  expect(read(null)).toEqual([])
  expect(read('{nope')).toEqual([])
  expect(read('{"mcpServers":[1]}')).toEqual([])
  expect(read('{}')).toEqual([])
  expect(userMcpServers({}, () => '{"mcpServers":{"a":{}}}')).toEqual([])
})

it('decides: only a resumed start on the blocking connect, with a server besides talos-app, is chained', () => {
  const on = { resume: 'id', env: { MCP_CONNECTION_NONBLOCKING: '0' } }
  expect(stallStep('a', on, ['x'])).toBe('again')
  expect(stallStep('b', on, ['x'])).toBe('only_talos')
  expect(stallStep('c', on, ['x'])).toBe('give_up')
  expect(stallStep('a', on, [])).toBe('none')
  expect(stallStep('a', { env: on.env }, ['x'])).toBe('none') // a fresh start
  expect(stallStep('a', { resume: 'id', env: {} }, ['x'])).toBe('none')
  expect(stallStep('a', { resume: 'id', env: { MCP_CONNECTION_NONBLOCKING: '1' } }, ['x'])).toBe('none')
})

it('has one failure sentence for the talos-app-only try', () => {
  expect(STALL_FAILED_DETAIL).toBe('the session did not finish starting in time, even with only the talos-app server')
})
