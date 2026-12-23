// The Memory view's Nyx read, app to Mac and back: one signed request and one answer, registered where every other read is.
// The answer is checked for the shapes Nyx is promised to return, and the request refuses anything the Mac does not read.
import { describe, expect, it } from 'vitest'
import { FRAME_TABLE, NyxReadFrame, NyxReadResultFrame } from '../src/index.ts'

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
  it('lets a newer Mac add a field to an item or a page without failing the answer', () => {
    expect(NyxReadResultFrame.safeParse({ ...res, items: [{ ...item, snippet: 's', rank: 1 }] }).success).toBe(true)
    const page = { ...item, body: 'b', source: null, version: 1, editor: 'x' }
    expect(NyxReadResultFrame.safeParse({ ...res, items: undefined, page }).success).toBe(true)
  })

  it('travels Mac to app only and is never stored', () => {
    expect(FRAME_TABLE['nyx.read_result']).toMatchObject({ durable: false, family: 'v2_read' })
    expect(FRAME_TABLE['nyx.read_result'].dirs).toEqual(['relay_to_app', 'bridge_to_relay'])
  })
})
