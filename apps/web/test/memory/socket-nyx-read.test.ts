// The app's side of nyx.read: the socket client sends the shapes the Mac reads, and the answer (which came through the relay)
// is parsed against the frame's own schema before any screen sees it.
import { describe, expect, it } from 'vitest'
import { TalosClientError } from '../../src/lib/client.ts'
import { createSocketNyxRead } from '../../src/lib/socketNyxRead.ts'

const env = { v: 1, id: '01HZX0000000000000000000A0', ts: '2026-12-09T10:00:00.000Z', type: 'nyx.read_result' }
const item = {
  id: 'p1',
  title: 'Juniper',
  scope: 'team',
  team_name: 'Atlas',
  citation: 'https://nyx.example.com/page/p1',
  snippet: 's',
}

function client(answer: (f: Record<string, unknown>) => Record<string, unknown>) {
  const sent: Array<Record<string, unknown>> = []
  const c = createSocketNyxRead({
    ask: async (f) => {
      sent.push(f)
      return { ...env, request_id: f.request_id, ...answer(f) }
    },
  })
  return { c, sent }
}

describe('socket nyx read', () => {
  it('sends one request per call, with its own fields only', async () => {
    const { c, sent } = client(() => ({ state: 'signed_in' }))
    await c.status()
    await c.signIn()
    await c.search('juniper')
    await c.open('p1')
    await c.signOut()
    expect(sent.map(({ type, op, q, page_id }) => [type, op, q, page_id])).toEqual([
      ['nyx.read', 'status', undefined, undefined],
      ['nyx.read', 'signin', undefined, undefined],
      ['nyx.read', 'search', 'juniper', undefined],
      ['nyx.read', 'open', undefined, 'p1'],
      ['nyx.read', 'signout', undefined, undefined],
    ])
    expect(new Set(sent.map((f) => f.request_id)).size).toBe(5)
  })

  it('returns the state, items and page of a good answer', async () => {
    const { c } = client(() => ({ state: 'ok', items: [item] }))
    expect(await c.search('j')).toEqual({ state: 'ok', items: [item] })
  })

  it('shows a state it does not know as unavailable, not as a failed answer, and drops what came with it', async () => {
    const { c } = client(() => ({ state: 'maybe', items: [item] }))
    expect(await c.search('j')).toEqual({ state: 'unavailable' })
  })

  it('accepts an item with a field added by a newer Mac', async () => {
    const { c } = client(() => ({ state: 'ok', items: [{ ...item, rank: 2 }] }))
    expect((await c.search('j')).items?.[0]?.id).toBe('p1')
  })

  it.each([
    ['a scope it does not know', { state: 'ok', items: [{ ...item, scope: 'world' }] }],
    ['a page with a body that is not text', { state: 'ok', page: { ...item, body: 5, source: null, version: 1 } }],
  ])('refuses an answer with %s', async (_why, body) => {
    const { c } = client(() => body)
    await expect(c.search('j')).rejects.toBeInstanceOf(TalosClientError)
  })

  it('sends the agent ops with the agent and the address, and returns the rows (an unknown row state stays a string)', async () => {
    const rows = [
      { id: 'main', state: 'on', tools: ['nyx_search'] },
      { id: 'trip', state: 'a_newer_state' },
    ]
    const { c, sent } = client(() => ({ state: 'ok', agents: rows }))
    expect((await c.agents()).agents).toEqual(rows)
    await c.agentAdd('main', 'https://nyx.example.com/')
    await c.agentRemove('trip', 'https://nyx.example.com/')
    expect(sent.map(({ op, agent, nyx_url }) => [op, agent, nyx_url])).toEqual([
      ['agents', undefined, undefined],
      ['agent_add', 'main', 'https://nyx.example.com/'],
      ['agent_remove', 'trip', 'https://nyx.example.com/'],
    ])
  })

  it('refuses rows the relay made up in the wrong shape', async () => {
    const { c } = client(() => ({ state: 'ok', agents: [{ id: 'main' }] }))
    await expect(c.agents()).rejects.toBeInstanceOf(TalosClientError)
  })
})
