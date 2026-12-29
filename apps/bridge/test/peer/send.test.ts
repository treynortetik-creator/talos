// peer_send: the checks, in the order the plan gives them. The loop guard and the chain come from what THIS bridge recorded.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { t, waitFor } from '@talos-app/testkit'
import { deliver, type Install, install, link, linkBoth, ownerSays, rowsOf, text } from './helpers.ts'

setDefaultTimeout(t(60_000))

let a: Install | undefined
let b: Install | undefined
afterEach(async () => {
  await a?.stop()
  await b?.stop()
  a = b = undefined
})

const send = (h: Install, args: Record<string, unknown>) => h.bridge.callTool('peer_send', args)

async function pair(cap?: number) {
  a = await install({ to: () => b })
  b = await install({ to: () => a })
  await linkBoth(a, b, cap ? { cap } : {})
  return { a, b }
}

describe('peer_send: who and what', () => {
  test('only main has the tool: not a thread session, not a headless job', async () => {
    const { toolsFor } = await import('../../src/tools/index.ts')
    const names = (o: Parameters<typeof toolsFor>[0]) => toolsFor(o).map((t) => t.name)
    expect(names({ scheduler: 'on' })).toContain('peer_send')
    expect(names({ scheduler: 'on', workerThread: 'trip' })).not.toContain('peer_send')
    expect(names({ scheduler: 'off', workerThread: 'trip' })).not.toContain('peer_send')
    const { AGENT_TOOLS } = await import('../../src/tools/table.ts')
    expect(AGENT_TOOLS.peer_send?.headless).toBe(false)
    expect(AGENT_TOOLS.peer_send?.worker).toBe(false)
    a = await install()
    const w = Object.create(a.bridge.ctx, { worker: { value: { thread: 'trip' } } })
    const { callTool } = await import('../../src/tools/index.ts')
    const refused = await callTool(w, 'peer_send', { peer: 'work', text: 'x' })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toContain('needs the live main session')
  })

  test('a secret-looking string is redacted before it leaves, and the answer says so', async () => {
    const { a, b } = await pair()
    const r = await send(a, {
      peer: 'work',
      text: 'use API_TOKEN=abcd1234efgh5678ijkl9012 for the call',
      label: 'TASK',
    })
    expect(r.isError, text(r)).toBeFalsy()
    expect(text(r)).toMatch(/1 item redacted/)
    await waitFor(() => b.peerNotes().length === 1, 4000, 'arrived')
    const got = b.peerNotes()[0]?.content ?? ''
    expect(got).not.toContain('abcd1234efgh5678ijkl9012')
    expect(got).toContain('[redacted]')
    expect(rowsOf(a).join('\n')).not.toContain('abcd1234efgh5678ijkl9012')
  })
})

describe('peer_send: the loop guard, from the bridge own records', () => {
  test('a reply to a message from one peer cannot be sent on to another peer', async () => {
    const { a, b } = await pair()
    const c = await install({ to: () => a })
    try {
      await link(a, c, { fromCalls: 'play', toCalls: 'house' })
      const f = await deliver(a, 'work', { label: 'TASK' })
      await ownerSays(a) // with the taint gone, the reply rule alone is what refuses it
      const r = await send(a, { peer: 'play', text: 'forwarding it', in_reply_to: f.msg.id })
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('goes back to work only')
      expect(a.calls).toHaveLength(0)
      // to the peer it came from, it is fine
      expect((await send(a, { peer: 'work', text: 'on it', in_reply_to: f.msg.id })).isError).toBeFalsy()
    } finally {
      await c.stop()
    }
    void b
  })
})

describe('peer_send: the sender daily cap and the receiver 429', () => {
  test('the receiver 429 daily_cap leads to a retry after the next UTC midnight', async () => {
    const x = await install({ to: () => b })
    a = x
    const y = await install({ to: () => a, clock: x.clock })
    b = y
    await linkBoth(x, y)
    // the receiver's cap is 1: make it so
    y.relay.peers.rows[0]!.cap = 1
    x.clock.set(Date.UTC(2026, 10, 18, 22, 0, 0))
    await send(x, { peer: 'work', text: 'first' })
    await waitFor(() => x.calls.length === 1, 4000, 'first')
    await send(x, { peer: 'work', text: 'second' })
    await waitFor(() => x.calls.length === 2, 4000, 'second')
    expect(x.calls[1]?.status).toBe(429)
    x.clock.jump(3600_000) // 23:00: still the same UTC day
    await x.bridge.ctx.peers?.drain()
    expect(x.calls).toHaveLength(2)
    x.clock.jump(61 * 60_000) // past midnight
    await waitFor(() => x.calls.length === 3, 4000, 'the retry')
    expect(x.calls[2]?.status).toBe(200)
    expect(x.calls[2]?.id).toBe(x.calls[1]?.id)
    await waitFor(() => y.peerNotes().length === 2, 4000, 'both landed')
  })
})
