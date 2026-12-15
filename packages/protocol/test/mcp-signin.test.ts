// The MCP sign-in frames and the card's action (src/mcp-signin.ts, models.ts MessageAction, frame-table.ts rows).
import { describe, expect, it } from 'vitest'
import {
  AGENT_CARD_KINDS,
  Card,
  frameRow,
  isAgentCardKind,
  MESSAGE_ACTION_MINTERS,
  Message,
  MessageAction,
  OWNER_FRAME_TYPES,
  parseFrame,
} from '../src/index.ts'

const env = (type: string) => ({ v: 1, id: '01JBF3V7Q8K2M4N6P8R0S1T2V3', ts: '2026-11-26T15:00:00.000Z', type })
const ULID = '01JBF3V7Q8K2M4N6P8R0S1T2V4'

describe('mcp sign-in frames', () => {
  it('the two requests are owner frames, the two answers are not, and none is stored', () => {
    expect(OWNER_FRAME_TYPES).toContain('mcp_sign_in_start')
    expect(OWNER_FRAME_TYPES).toContain('mcp_sign_in_complete')
    for (const t of ['mcp_sign_in_start', 'mcp_sign_in_complete', 'mcp_sign_in_started', 'mcp_sign_in_completed'])
      expect(frameRow(t)).toMatchObject({ durable: false, ephemeral: 'read' })
    expect(frameRow('mcp_sign_in_started')?.signed).toBeNull()
  })

  it('a request without an owner signature does not parse, and an extra key is refused', () => {
    const bare = { ...env('mcp_sign_in_start'), request_id: ULID, server: 'docs' }
    expect(parseFrame(bare).ok).toBe(false)
    const signed = { ...bare, device_id: 'd_'.padEnd(10, 'a'), osig: 'A'.repeat(86) }
    expect(parseFrame({ ...signed, extra: 1 }).ok).toBe(false)
  })

  it('an answer parses with its words, and one with no server name does not', () => {
    const ok = {
      ...env('mcp_sign_in_started'),
      request_id: ULID,
      server: 'docs',
      ok: false,
      why: 'not in the server list',
    }
    expect(parseFrame(ok).ok).toBe(true)
    expect(parseFrame({ ...ok, server: '' }).ok).toBe(false)
    const done = { ...env('mcp_sign_in_completed'), request_id: ULID, server: 'docs', status: 'connected', ok: true }
    expect(parseFrame(done).ok).toBe(true)
  })
})

describe('the mcp_signin message action', () => {
  const base = {
    id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V3',
    thread_id: 'general',
    author: 'system',
    kind: 'text',
    text: 'x',
    created_at: '2026-11-26T15:00:00.000Z',
  }
  it('names the server and its configured host, and never keeps a page address (the address comes only in the signed start reply)', () => {
    const r = MessageAction.parse({
      kind: 'mcp_signin',
      server: 'docs',
      host: 'mcp.example.com',
      url: 'https://auth.example.com/authorize?state=abc',
    })
    expect(r).toEqual({ kind: 'mcp_signin', server: 'docs', host: 'mcp.example.com' })
    expect(JSON.stringify(Message.parse({ ...base, actions: [r] }))).not.toContain('auth.example.com')
    expect(MessageAction.safeParse({ kind: 'mcp_signin', server: '' }).success).toBe(false)
  })
  it('the started reply takes an http(s) page address and nothing else', () => {
    const started = { ...env('mcp_sign_in_started'), request_id: ULID, server: 'docs', ok: true }
    expect(parseFrame({ ...started, url: 'https://a.example.com/x?y=1' }).ok).toBe(true)
    expect(parseFrame(started).ok).toBe(true)
    for (const url of ['javascript:alert(1)', 'data:text/html,x', '//a.example.com', 'ftp://a.example.com'])
      expect(parseFrame({ ...started, url }).ok).toBe(false)
  })
  it('a thread note names its thread, and an agent card of this kind is refused', () => {
    const r = MessageAction.parse({ kind: 'mcp_signin', server: 'docs', thread: 'trip' })
    expect(r).toEqual({ kind: 'mcp_signin', server: 'docs', thread: 'trip' })
    expect(Card.shape.kind.safeParse('generic').success).toBe(true) // a real kind parses
    expect(Card.shape.kind.safeParse('mcp_signin').success).toBe(false)
  })
  it('the sign-in row is minted by the bridge only, and is not a card kind an agent could ask for', () => {
    expect(MESSAGE_ACTION_MINTERS.mcp_signin).toBe('bridge')
    expect(isAgentCardKind('mcp_signin')).toBe(false)
    expect((AGENT_CARD_KINDS as readonly string[]).includes('mcp_signin')).toBe(false)
  })
  it('a row whose action this reader does not know shows its text with no actions, never a failed message', () => {
    const m = Message.parse({ ...base, actions: [{ kind: 'from_the_future', x: 1 }] })
    expect(m.actions).toBeUndefined()
    expect(Message.parse({ ...base, actions: [{ kind: 'open_terminal', thread: 'trip' }] }).actions).toHaveLength(1)
  })
})
