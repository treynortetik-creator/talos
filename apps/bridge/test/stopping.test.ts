// The read_inbound write tracking of stopping.ts: a response counts as written only when the transport took it, and a
// cancelled request leaves nothing to wait for. (server.ts wires these to the real MCP transport.)
import { describe, expect, test } from 'bun:test'
import { trackWrites } from '../src/stopping.ts'

const fakeTransport = (fail = false) => {
  const sent: unknown[] = []
  return {
    sent,
    async send(message: unknown) {
      if (fail) throw new Error('the pipe is closed')
      sent.push(message)
    },
  }
}

describe('trackWrites', () => {
  test('a write that failed is not reported as written, and the error still reaches the caller', async () => {
    const t = fakeTransport(true)
    const written: Array<string | number> = []
    trackWrites(t as never, (id) => written.push(id))
    await expect(t.send({ jsonrpc: '2.0', id: 8, result: {} })).rejects.toThrow('closed')
    expect(written).toEqual([])
  })
})
