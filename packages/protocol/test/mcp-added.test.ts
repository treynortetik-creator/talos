// The added-tools schema (mcp-added.ts): what a stored list, a request and an answer may hold. Names are neutral examples.
import { describe, expect, it } from 'vitest'
import {
  clientSecretBlock,
  MCP_ADDED_WORDING,
  McpAddedCandidate,
  McpAddedRequestFrame,
  McpAddedResultFrame,
  McpAddedServer,
  parseFrame,
  parseMcpAddedFile,
} from '../src/index.ts'

const http = { name: 'example-notes', type: 'http', url: 'https://tools.example.test/mcp', headers: {} }
const stdio = { name: 'example-files', type: 'stdio', command: 'npx', args: ['-y', 'example-files-server'], env: {} }

describe('McpAddedServer', () => {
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
})

describe('what an answer says about Claude’s own setup (a candidate)', () => {
  const base = { name: 'example-linked', type: 'http', target: 'https://tools.example.test/linked' }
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
    // a client secret typed for the import has its own place, with the same rule as a value (#2121)
    expect(McpAddedRequestFrame.safeParse({ ...req, client_secret: 'typed' }).success).toBe(true)
    expect(McpAddedRequestFrame.safeParse({ ...req, client_secret: 'a\nb' }).success).toBe(false)
    expect(McpAddedRequestFrame.safeParse({ ...req, client_secret: 'x'.repeat(2001) }).success).toBe(false)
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
  it('an answer row has no place for a secret', () => {
    const row = { name: 'example-notes', type: 'http', target: 'https://tools.example.test/mcp', has_secrets: true }
    const ok = McpAddedResultFrame.safeParse({ ...base, type: 'mcp_added.result', ok: true, servers: [row] })
    expect(ok.success).toBe(true)
    expect(Object.keys(ok.success ? (ok.data.servers[0] as object) : {})).not.toContain('headers')
  })
})

describe('which tools a client secret can be used with (#2121)', () => {
  const at = (url: string, headers = {}) => clientSecretBlock({ url, headers })
  it('an address with any place a key can sit cannot', () => {
    for (const u of [
      'https://user:pw@example.com/mcp',
      'https://user@example.com/mcp',
      'https://tools.example.test/mcp?api_key=v',
      'https://tools.example.test/mcp?',
      'https://tools.example.test/mcp#v',
      'https://tools.example.test/${KEY}/mcp',
      '${BASE}/mcp',
      'https://tools.example.test/a1b2c3d4e5f6a7b8c9d0/mcp',
      'https://tools.example.test/%61%31b2c3d4e5f6a7b8c9d0/mcp',
      'https://tools.example.test/s/1b4e28ba-2fa1-11d2-883f-0016d3cca427/mcp',
      `https://tools.example.test/${'abcdefgh'.repeat(4)}`,
      'https://tools.example.test/%E0%A4%A/mcp',
    ])
      expect(at(u), u).toBe(MCP_ADDED_WORDING.secretAddress)
  })
  it('a tool with any header cannot, a reference and an empty one too', () => {
    for (const v of ['v', '${KEY}', ''])
      expect(at('https://tools.example.test/mcp', { 'X-Key': v })).toBe(MCP_ADDED_WORDING.secretHeaders)
  })
})
