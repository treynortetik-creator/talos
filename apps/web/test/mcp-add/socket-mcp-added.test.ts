// The socket client for added tools (lib/socketMcpAdded.ts): the relay carries the Mac's answer and could write anything into it, so an
// answer that does not fit the schema, or an add the answer does not show, is refused and never shown as done.
import { MCP_ADDED_WORDING } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { createSocketMcpAdded, toMcpAddedAnswer } from '../../src/lib/socketMcpAdded.ts'

const base = {
  v: 1,
  id: '01JBF3V7Q8K2M4N6P8R0S2T46J',
  ts: '2026-12-14T10:00:00.000Z',
  type: 'mcp_added.result',
  request_id: '01JBF3V7Q8K2M4N6P8R0S2T46K',
}
const row = { name: 'example-notes', type: 'http', target: 'https://tools.example.test/mcp', has_secrets: false }
const server = { name: 'example-notes', type: 'http', url: 'https://tools.example.test/mcp', headers: {} } as const

describe('the answer', () => {
  it('a good answer comes through as rows; a refusal carries the Mac’s own words', () => {
    expect(toMcpAddedAnswer({ ...base, ok: true, servers: [row] })).toEqual({ servers: [row] })
    expect(toMcpAddedAnswer({ ...base, ok: false, servers: [], error: MCP_ADDED_WORDING.taken })).toEqual({
      servers: [],
      error: MCP_ADDED_WORDING.taken,
    })
    // not ok with no words is still not shown as fine
    expect(toMcpAddedAnswer({ ...base, ok: false, servers: [] }).error).toBeTruthy()
  })
  it('a forged answer is refused', () => {
    expect(() => toMcpAddedAnswer({ ...base, ok: true, servers: [{ ...row, type: 'carrier-pigeon' }] })).toThrow()
    expect(() => toMcpAddedAnswer({ ...base, ok: true })).toThrow()
    expect(() => toMcpAddedAnswer({ ...base, ok: true, servers: Array.from({ length: 51 }, () => row) })).toThrow()
  })
})

describe('the requests', () => {
  const rig = (answer: Record<string, unknown>) => {
    const sent: Record<string, unknown>[] = []
    return { sent, client: createSocketMcpAdded({ ask: async (f) => (sent.push(f), { ...base, ...answer }) }) }
  }
  it('sends one owner request per call, with the op and the tool', async () => {
    const { client, sent } = rig({ ok: true, servers: [row] })
    await client.add(server)
    await client.list()
    await client.candidates()
    expect(sent.map((f) => [f.type, f.op])).toEqual([
      ['mcp_added.request', 'add'],
      ['mcp_added.request', 'list'],
      ['mcp_added.request', 'candidates'],
    ])
    expect(sent[0]?.server).toEqual(server)
  })
  it('an import sends the name and only the values typed again, and is refused if the answer does not list the tool', async () => {
    const { client, sent } = rig({ ok: true, servers: [row] })
    await client.importTool('example-notes', { Authorization: 'typed-again' })
    await client.importTool('example-notes')
    expect(sent.map((f) => [f.op, f.name, f.values])).toEqual([
      ['import', 'example-notes', { Authorization: 'typed-again' }],
      ['import', 'example-notes', undefined],
    ])
    expect(sent.every((f) => !('server' in f))).toBe(true)
    await expect(rig({ ok: true, servers: [] }).client.importTool('example-notes')).rejects.toMatchObject({
      code: 'bad_frame',
    })
  })
  it('a client secret typed for an import travels in its own field, and only when there is one (#2121)', async () => {
    const { client, sent } = rig({ ok: true, servers: [row] })
    await client.importTool('example-notes', {}, 'typed-secret')
    await client.importTool('example-notes', {}, '')
    expect(sent[0]).toMatchObject({ op: 'import', name: 'example-notes', client_secret: 'typed-secret' })
    expect(sent[0]).not.toHaveProperty('values')
    expect(sent[1]).not.toHaveProperty('client_secret')
  })
  it('an add the answer does not show, and a remove it still shows, are refused', async () => {
    await expect(rig({ ok: true, servers: [] }).client.add(server)).rejects.toMatchObject({ code: 'bad_frame' })
    await expect(rig({ ok: true, servers: [row] }).client.remove('example-notes')).rejects.toMatchObject({
      code: 'bad_frame',
    })
    await expect(rig({ ok: true, servers: [] }).client.remove('example-notes')).resolves.toEqual({ servers: [] })
  })
})
