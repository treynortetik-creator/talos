// The Memory view's Nyx read, app to Mac and back: one signed request and one answer, registered where every other read is.
// The answer is checked for the shapes Nyx is promised to return, and the request refuses anything the Mac does not read.
import { describe, expect, it } from 'vitest'
import {
  FRAME_TABLE,
  frameSchemas,
  NYX_AGENTS_FEATURE,
  NyxReadFrame,
  NyxReadResultFrame,
  V2_READ_OWNER_FRAME_TYPES,
  V2_READ_RESPONSE_FOR,
} from '../src/index.ts'

const env = { v: 1, id: '01HZX0000000000000000000A0', ts: '2026-12-09T10:00:00.000Z' }
const ULID = '01HZX0000000000000000000B1'
const owner = { device_id: 'd_rjxnk4xufxem5xago5zd', osig: 'A'.repeat(86) }
const req = { ...env, type: 'nyx.read', request_id: ULID, op: 'search', q: 'juniper', ...owner }
const item = {
  id: '5d2c9f1e-7a33-4b0e-9a55-0d6a2b1c3e4f',
  title: 'Juniper notes',
  scope: 'team',
  team_name: 'Atlas',
  citation: 'https://nyx.example.com/page/5d2c9f1e',
}
const res = { ...env, type: 'nyx.read_result', request_id: ULID, state: 'ok', items: [{ ...item, snippet: 'a line' }] }

describe('nyx.read registration', () => {
  it('is a signed owner read answered by nyx.read_result, app to Mac only', () => {
    expect(frameSchemas['nyx.read']).toBe(NyxReadFrame)
    expect(frameSchemas['nyx.read_result']).toBe(NyxReadResultFrame)
    expect(FRAME_TABLE['nyx.read']).toMatchObject({ signed: 'owner', family: 'v2_read', durable: false })
    expect(FRAME_TABLE['nyx.read'].dirs).toEqual(['app_to_relay', 'relay_to_bridge'])
    expect(V2_READ_OWNER_FRAME_TYPES).toContain('nyx.read')
    expect(V2_READ_RESPONSE_FOR['nyx.read']).toBe('nyx.read_result')
  })

  it('parses each of the five requests and refuses an unknown op or a stray field', () => {
    for (const op of ['status', 'signin', 'signout'])
      expect(NyxReadFrame.safeParse({ ...req, op, q: undefined }).success).toBe(true)
    expect(NyxReadFrame.safeParse(req).success).toBe(true)
    expect(NyxReadFrame.safeParse({ ...req, op: 'open', q: undefined, page_id: item.id }).success).toBe(true)
    expect(NyxReadFrame.safeParse({ ...req, op: 'delete' }).success).toBe(false)
    expect(NyxReadFrame.safeParse({ ...req, token: 'x' }).success).toBe(false)
    // the page id must not shadow the frame's own id
    const { id: _id, ...noId } = req
    expect(NyxReadFrame.safeParse(noId).success).toBe(false)
    expect(NyxReadFrame.safeParse({ ...req, q: 'x'.repeat(501) }).success).toBe(false)
  })
})

describe('nyx.read_result', () => {
  it('parses results, a page, a sign-in address and each plain state', () => {
    expect(NyxReadResultFrame.safeParse(res).success).toBe(true)
    const page = { ...item, body: '# Notes', source: 'Minutes', version: 3 }
    expect(NyxReadResultFrame.safeParse({ ...res, items: undefined, page }).success).toBe(true)
    expect(
      NyxReadResultFrame.safeParse({
        ...res,
        state: 'signed_out',
        items: undefined,
        url: 'https://nyx.example.com/authorize?x=1',
      }).success,
    ).toBe(true)
    for (const state of ['signed_in', 'signed_out', 'expired', 'timeout', 'unavailable', 'gone'])
      expect(NyxReadResultFrame.safeParse({ ...res, state, items: undefined }).success).toBe(true)
  })

  it('lets a newer Mac add a field to an item or a page without failing the answer', () => {
    expect(NyxReadResultFrame.safeParse({ ...res, items: [{ ...item, snippet: 's', rank: 1 }] }).success).toBe(true)
    const page = { ...item, body: 'b', source: null, version: 1, editor: 'x' }
    expect(NyxReadResultFrame.safeParse({ ...res, items: undefined, page }).success).toBe(true)
  })

  it('refuses a scope it does not know, an unknown state and too many results', () => {
    expect(NyxReadResultFrame.safeParse({ ...res, items: [{ ...item, scope: 'world', snippet: '' }] }).success).toBe(
      false,
    )
    expect(NyxReadResultFrame.safeParse({ ...res, state: 'maybe' }).success).toBe(false)
    expect(NyxReadResultFrame.safeParse({ ...res, items: Array(51).fill({ ...item, snippet: '' }) }).success).toBe(
      false,
    )
  })

  it('travels Mac to app only and is never stored', () => {
    expect(FRAME_TABLE['nyx.read_result']).toMatchObject({ durable: false, family: 'v2_read' })
    expect(FRAME_TABLE['nyx.read_result'].dirs).toEqual(['relay_to_app', 'bridge_to_relay'])
  })

  it('takes the agent ops with an agent and the address the owner saw, and carries the agent rows back', () => {
    expect(NYX_AGENTS_FEATURE).toBe('nyx-agents/1')
    for (const op of ['agents', 'agent_add', 'agent_remove'])
      expect(
        NyxReadFrame.safeParse({ ...req, op, q: undefined, agent: 'main', nyx_url: 'https://nyx.example.com' }).success,
      ).toBe(true)
    expect(NyxReadFrame.safeParse({ ...req, op: 'agent_add', q: undefined, agent: '' }).success).toBe(false)
    const rows = [
      { id: 'main', state: 'on', tools: ['nyx_search', 'nyx_open'] },
      { id: 'ops', state: 'failed', why: 'Nyx could not be reached' },
      { id: 'later', state: 'some_future_state' },
    ]
    const answer = { ...env, type: 'nyx.read_result', request_id: ULID, state: 'ok', agents: rows }
    expect(NyxReadResultFrame.safeParse(answer).success).toBe(true)
    expect(NyxReadResultFrame.safeParse({ ...answer, agents: [{ id: 'x' }] }).success).toBe(false)
  })
})
