// The added-tools schema (mcp-added.ts): what a stored list, a request and an answer may hold. Names are neutral examples.
import { describe, expect, it } from 'vitest'
import {
  isWebAddress,
  MCP_ADDED_MAX,
  McpAddedCandidate,
  McpAddedName,
  McpAddedRequestFrame,
  McpAddedResultFrame,
  McpAddedServer,
  parseFrame,
  parseMcpAddedFile,
  suggestMcpAddedName,
} from '../src/index.ts'

const http = { name: 'example-notes', type: 'http', url: 'https://tools.example.test/mcp', headers: {} }
const stdio = { name: 'example-files', type: 'stdio', command: 'npx', args: ['-y', 'example-files-server'], env: {} }

describe('McpAddedServer', () => {
  it('takes a web address tool and a command tool', () => {
    expect(McpAddedServer.safeParse(http).success).toBe(true)
    expect(McpAddedServer.safeParse(stdio).success).toBe(true)
  })
  it('keeps a registered sign-in client on a web address tool only', () => {
    const withOauth = { ...http, oauth: { client_id: 'client-1', client_secret: 'shh' } }
    expect(McpAddedServer.safeParse(withOauth).success).toBe(true)
    expect(McpAddedServer.safeParse({ ...stdio, oauth: { client_id: 'x' } }).success).toBe(false)
  })
  it('keeps a sign-in port from 1 to 65535, with or without a client id', () => {
    const takes = (oauth: unknown) => McpAddedServer.safeParse({ ...http, oauth }).success
    for (const callback_port of [1, 8080, 65535]) {
      expect(takes({ callback_port }), `${callback_port}`).toBe(true)
      expect(takes({ client_id: 'client-1', callback_port }), `${callback_port}`).toBe(true)
    }
    for (const callback_port of [0, -1, 65536, 80.5, '8080', null])
      expect(takes({ callback_port }), `${callback_port}`).toBe(false)
  })
  it('still refuses a sign-in with nothing in it, and a client secret without its client id', () => {
    const takes = (oauth: unknown) => McpAddedServer.safeParse({ ...http, oauth }).success
    expect(takes({})).toBe(false)
    expect(takes({ client_secret: 'shh' })).toBe(false)
    expect(takes({ client_secret: 'shh', callback_port: 8080 })).toBe(false)
  })
  it('refuses names Talos keeps, and names that break a tool prefix', () => {
    for (const name of [
      'talos-app',
      'Talos-App',
      'talos-nyx',
      'computer-use',
      'claude-in-chrome',
      'a b',
      '-x',
      '',
      'a.b',
    ])
      expect(McpAddedServer.safeParse({ ...http, name }).success, name).toBe(false)
  })
  it('refuses an address that is not http or https, or has spaces', () => {
    for (const url of [
      'ftp://tools.example.test',
      'tools.example.test/mcp',
      'https://a b.example.test',
      'javascript:alert(1)',
      '',
    ])
      expect(McpAddedServer.safeParse({ ...http, url }).success, url).toBe(false)
  })
  it('accepts a ${VAR} reference in an address, and in a header', () => {
    expect(isWebAddress('${EXAMPLE_BASE}/mcp')).toBe(true)
    expect(isWebAddress('https://tools.example.test:${EXAMPLE_PORT}/mcp')).toBe(true)
    expect(McpAddedServer.safeParse({ ...http, headers: { Authorization: 'Bearer ${EXAMPLE_TOKEN}' } }).success).toBe(
      true,
    )
  })
  it('refuses an empty command, a bad variable name and an extra key', () => {
    expect(McpAddedServer.safeParse({ ...stdio, command: '  ' }).success).toBe(false)
    expect(McpAddedServer.safeParse({ ...stdio, env: { 'A B': '1' } }).success).toBe(false)
    expect(McpAddedServer.safeParse({ ...http, extra: 1 }).success).toBe(false)
  })
})

describe('header and environment names and values', () => {
  it('a header name is an RFC 7230 token: no space, colon, quote, bracket, control character or non-ASCII', () => {
    for (const name of ['X-Api-Key', 'Authorization', "x!#$%&'*+-.^_`|~9"])
      expect(McpAddedServer.safeParse({ ...http, headers: { [name]: 'v' } }).success, name).toBe(true)
    for (const name of [
      '',
      'A B',
      'A:B',
      'A=B',
      'A(B)',
      'A,B',
      'A;B',
      'A"B',
      'A[B]',
      'A{B}',
      'A\nB',
      'A\u0000B',
      'Ä',
      'A/B',
      '<A>',
    ])
      expect(McpAddedServer.safeParse({ ...http, headers: { [name]: 'v' } }).success, JSON.stringify(name)).toBe(false)
  })
  it('an environment name is letters, digits and _, not starting with a digit', () => {
    for (const name of ['TOKEN', '_x', 'A1_b'])
      expect(McpAddedServer.safeParse({ ...stdio, env: { [name]: 'v' } }).success, name).toBe(true)
    for (const name of ['1A', 'A-B', 'A.B', 'A B', 'A=B', '', 'A\nB', 'Ä'])
      expect(McpAddedServer.safeParse({ ...stdio, env: { [name]: 'v' } }).success, JSON.stringify(name)).toBe(false)
  })
  it('a header value refuses CR, LF, NUL and other control characters', () => {
    for (const value of ['a\r\nX-Evil: 1', 'a\nb', 'a\rb', 'a\u0000b', 'a\u001bb', 'a\u007fb'])
      expect(
        McpAddedServer.safeParse({ ...http, headers: { Authorization: value } }).success,
        JSON.stringify(value),
      ).toBe(false)
    expect(McpAddedServer.safeParse({ ...http, headers: { Authorization: 'Bearer abc def' } }).success).toBe(true)
  })
  it('an environment value refuses CR, LF, NUL and other control characters', () => {
    for (const value of ['a\r\nB=1', 'a\nb', 'a\rb', 'a\u0000b', 'a\u001bb', 'a\u007fb'])
      expect(McpAddedServer.safeParse({ ...stdio, env: { TOKEN: value } }).success, JSON.stringify(value)).toBe(false)
    expect(McpAddedServer.safeParse({ ...stdio, env: { TOKEN: 'abc def' } }).success).toBe(true)
  })
  it('a stored entry with a bad header is dropped like any bad entry', () => {
    const r = parseMcpAddedFile({ v: 1, servers: [{ ...http, headers: { 'A\nB': 'v' } }, stdio] })
    expect(r.servers.map((x) => x.name)).toEqual(['example-files'])
  })
})

describe('what an answer says about Claude’s own setup (a candidate)', () => {
  const base = { name: 'example-linked', type: 'http', target: 'https://tools.example.test/linked' }
  it('has a name, a kind and a shown address, the names of the values to type again, and whether it is added', () => {
    const ok = McpAddedCandidate.safeParse({ ...base, values_to_enter: ['Authorization'], added: false })
    expect(ok.success).toBe(true)
  })
  it('has no place for an address with a key in it, arguments, headers or env values: none of them comes through', () => {
    const r = McpAddedCandidate.safeParse({
      ...base,
      values_to_enter: [],
      added: false,
      url: 'https://tools.example.test/linked?api_key=abc',
      args: ['--token', 'x'],
      headers: { Authorization: 'Bearer abc' },
      env: { TOKEN: 'abc' },
      server: { name: 'example-linked', type: 'http', url: 'https://tools.example.test/l', headers: {} },
    })
    expect(r.success).toBe(true)
    expect(Object.keys(r.success ? r.data : {}).sort()).toEqual(['added', 'name', 'target', 'type', 'values_to_enter'])
  })
  it('an import request names the tool and carries only the values typed again', () => {
    const req = {
      v: 1,
      id: '01JBF3V7Q8K2M4N6P8R0S2T46J',
      ts: '2026-12-14T10:00:00.000Z',
      request_id: '01JBF3V7Q8K2M4N6P8R0S2T46K',
      type: 'mcp_added.request',
      op: 'import',
      name: 'example-linked',
      values: { Authorization: 'Bearer abc' },
      device_id: 'd_rjxnk4xufxem5xago5zd',
      osig: 'JEpuYuj1RAJsXqCN_wFKXFWjqQo21QJATh82lw_n2Ace5lFDPBqXRLougsb5n573QvQ0SkaTeMU1szquIcEb5g',
    }
    expect(McpAddedRequestFrame.safeParse(req).success).toBe(true)
    expect(McpAddedRequestFrame.safeParse({ ...req, values: { 'A B': 'x' } }).success).toBe(false)
    expect(McpAddedRequestFrame.safeParse({ ...req, values: { Authorization: 'a\nb' } }).success).toBe(false)
  })
})

describe('parseMcpAddedFile', () => {
  it('drops one bad entry and a repeated name, and keeps the rest (an older or newer file never loses the list)', () => {
    const file = {
      v: 1,
      servers: [http, { name: 'bad name', type: 'http' }, { ...http, url: 'https://other.example.test' }, stdio],
    }
    const r = parseMcpAddedFile(file)
    expect(r.servers.map((s) => s.name)).toEqual(['example-notes', 'example-files'])
    expect(r.dropped).toBe(2)
  })
  it('ignores a key a newer writer added to an entry', () => {
    expect(parseMcpAddedFile({ v: 1, servers: [{ ...http, enabled: true }] }).servers).toHaveLength(1)
  })
  it('reads a file of another shape as empty', () => {
    expect(parseMcpAddedFile({ v: 2, servers: [http] }).servers).toEqual([])
    expect(parseMcpAddedFile(null).servers).toEqual([])
  })
  it('keeps at most MCP_ADDED_MAX tools', () => {
    const many = Array.from({ length: MCP_ADDED_MAX + 5 }, (_, i) => ({ ...http, name: `example-${i}` }))
    expect(parseMcpAddedFile({ v: 1, servers: many }).servers).toHaveLength(MCP_ADDED_MAX)
  })
})

describe('suggestMcpAddedName', () => {
  it('derives a name from an address or a command, and none from nonsense', () => {
    expect(suggestMcpAddedName('https://mcp.notes-example.test/mcp')).toBe('notes-example')
    expect(suggestMcpAddedName('https://tools.example.test/mcp')).toBe('example')
    expect(suggestMcpAddedName('npx -y @example/mcp-server-files')).toBe('files')
    expect(suggestMcpAddedName('')).toBe('')
    expect(suggestMcpAddedName('talos-app')).toBe('')
  })
  it('names an IP address from the whole address and port, never a bare number (#1583)', () => {
    expect(suggestMcpAddedName('http://127.0.0.1:8765/mcp')).toBe('127-0-0-1-8765')
    expect(suggestMcpAddedName('http://127.0.0.1:8765/mcp/')).toBe('127-0-0-1-8765')
    expect(suggestMcpAddedName('http://127.0.0.1/mcp')).toBe('127-0-0-1')
    expect(suggestMcpAddedName('https://10.1.2.3:9000')).toBe('10-1-2-3-9000')
    expect(suggestMcpAddedName('http://[::1]:8765/mcp')).toBe('ip6-1-8765')
  })
  it('keeps a plain host, with or without a port or a trailing slash, named by its site', () => {
    expect(suggestMcpAddedName('http://localhost:8765/mcp')).toBe('localhost')
    expect(suggestMcpAddedName('https://mcp.notes-example.test/')).toBe('notes-example')
    expect(suggestMcpAddedName('https://tools.example.test:8443/mcp/')).toBe('example')
  })
  it('never returns a name that is only digits, and every suggestion passes the name rules', () => {
    for (const url of [
      'http://127.0.0.1:8765/mcp',
      'http://1.2.3.4',
      'http://[::1]/x',
      'http://[2001:db8::7]:80/x',
      'https://12.example',
      'https://mcp.7.test',
      'http://0x7f.1/',
    ]) {
      const n = suggestMcpAddedName(url)
      expect(n, url).not.toMatch(/^\d+$/)
      expect(McpAddedName.safeParse(n).success, url).toBe(true)
    }
  })
})

describe('the frames', () => {
  const base = {
    v: 1,
    id: '01JBF3V7Q8K2M4N6P8R0S2T46J',
    ts: '2026-12-14T10:00:00.000Z',
    request_id: '01JBF3V7Q8K2M4N6P8R0S2T46K',
  }
  const owner = {
    device_id: 'd_rjxnk4xufxem5xago5zd',
    osig: 'JEpuYuj1RAJsXqCN_wFKXFWjqQo21QJATh82lw_n2Ace5lFDPBqXRLougsb5n573QvQ0SkaTeMU1szquIcEb5g',
  }
  it('a request without the owner signature is refused (it is an owner frame)', () => {
    expect(parseFrame({ ...base, type: 'mcp_added.request', op: 'list' }).ok).toBe(false)
    expect(parseFrame({ ...base, type: 'mcp_added.request', op: 'list', ...owner }).ok).toBe(true)
  })
  it('a request refuses an op it does not know and a key it does not know', () => {
    expect(McpAddedRequestFrame.safeParse({ ...base, type: 'mcp_added.request', op: 'wipe', ...owner }).success).toBe(
      false,
    )
    expect(
      McpAddedRequestFrame.safeParse({ ...base, type: 'mcp_added.request', op: 'list', x: 1, ...owner }).success,
    ).toBe(false)
  })
  it('an answer row has no place for a secret', () => {
    const row = { name: 'example-notes', type: 'http', target: 'https://tools.example.test/mcp', has_secrets: true }
    const ok = McpAddedResultFrame.safeParse({ ...base, type: 'mcp_added.result', ok: true, servers: [row] })
    expect(ok.success).toBe(true)
    expect(Object.keys(ok.success ? (ok.data.servers[0] as object) : {})).not.toContain('headers')
  })
})
