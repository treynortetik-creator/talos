// The tool-server list of an SDK Main (mcp-servers.ts): the schema, the frame's place in the tables, and the words and groups the
// app draws from it.
import { describe, expect, it } from 'vitest'
import {
  CLAUDE_ACCOUNT_CONNECTORS_URL,
  DIRECTION_TYPES,
  FRAME_TABLE,
  frameSchemas,
  isClaudeAccountServer,
  MCP_SERVERS_FEATURE,
  McpServerList,
  mcpServersFromSdk,
  mcpStatusWords,
  parseFrame,
} from '../src/index.ts'

const entry = { name: 'notes', status: 'connected', scope: 'user', tools: 3 }
const env = { v: 1, id: '01HZX0000000000000000000AA', ts: '2026-01-01T00:00:00.000Z' }

describe('McpServerList', () => {
  it('takes name, status, scope and an optional tool count', () => {
    expect(McpServerList.safeParse([entry, { name: 'x', status: 'needs-auth' }]).success).toBe(true)
  })
  it('refuses an unknown status, a negative count and an extra field', () => {
    expect(McpServerList.safeParse([{ ...entry, status: 'weird' }]).success).toBe(false)
    expect(McpServerList.safeParse([{ ...entry, tools: -1 }]).success).toBe(false)
    expect(McpServerList.safeParse([{ ...entry, secret: 'x' }]).success).toBe(false)
  })
  it('caps the list', () => {
    expect(
      McpServerList.safeParse(Array.from({ length: 101 }, (_, i) => ({ name: `s${i}`, status: 'connected' }))).success,
    ).toBe(false)
  })
})

describe('the session.mcp_servers frame', () => {
  it('parses, and travels bridge to relay to apps only', () => {
    const f = parseFrame({ ...env, type: 'session.mcp_servers', servers: [entry], at: env.ts })
    expect(f.ok).toBe(true)
    expect(frameSchemas['session.mcp_servers']).toBeDefined()
    expect(FRAME_TABLE['session.mcp_servers'].toApps).toBe(true)
    expect(DIRECTION_TYPES.bridge_to_relay as readonly string[]).toContain('session.mcp_servers')
    expect(DIRECTION_TYPES.app_to_relay as readonly string[]).not.toContain('session.mcp_servers')
    expect(MCP_SERVERS_FEATURE).toBe('mcp-servers/1')
  })
})

describe('words and groups', () => {
  it('says each status in plain words', () => {
    expect(mcpStatusWords('connected')).toBe('Connected')
    expect(mcpStatusWords('needs-auth')).toBe('Needs sign-in')
    expect(mcpStatusWords('failed')).toBe('Failed')
    expect(mcpStatusWords('disabled')).toBe('Off')
    expect(mcpStatusWords('pending')).toBe('Starting')
  })
  it('knows a server of the Claude account by its scope', () => {
    expect(isClaudeAccountServer({ name: 'a', status: 'connected', scope: 'claudeai' })).toBe(true)
    expect(isClaudeAccountServer({ name: 'a', status: 'connected', scope: 'user' })).toBe(false)
    expect(isClaudeAccountServer({ name: 'a', status: 'connected' })).toBe(false)
    expect(CLAUDE_ACCOUNT_CONNECTORS_URL).toBe('https://claude.ai/settings/connectors')
  })
})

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
