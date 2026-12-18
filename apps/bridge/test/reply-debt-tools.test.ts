// The tools around the reply debt (#2058): read_inbound arms a row for Main, a reply or the settle seam of a card clears it, no_answer
// clears it and sends nothing, and Main's read tells the phone "Seen". Real bridge (harness); made-up names and words.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { queueMainInbound } from '../src/main-inbound.ts'
import { callTool } from '../src/tools/index.ts'
import { readInboundTool } from '../src/tools/read-inbound.ts'
import { type Harness, startHarness } from './helpers.ts'

let h: Harness
let ctx: Harness['bridge']['ctx']
let seq = 0
let general = ''
beforeEach(async () => {
  h = await startHarness()
  ctx = h.bridge.ctx
  ctx.env.mainSdk = true
  general = ctx.config.config.default_thread
})
afterEach(async () => {
  ctx.env.mainSdk = false
  await h.stop()
})

const queue = (content: string, meta: Record<string, string> = {}) => {
  const id = `m_${String(++seq).padStart(26, '0').replace(/0/g, 'A')}`
  queueMainInbound(
    ctx.store.db,
    h.home,
    { content, meta: { thread_id: general, kind: 'text', trust: 'owner', message_id: id, ...meta } },
    Date.now(),
  )
  return id
}
const read = async (ack?: string) => {
  const r = (await readInboundTool.handler(ctx, ack ? { ack_batch: ack } : {})) as { content: Array<{ text?: string }> }
  return JSON.parse(r.content.map((c) => c.text ?? '').join('')) as { batch_id?: string }
}
const owed = () => ctx.seen.debt?.owed('main').map((d) => d.message_id) ?? []

describe("arming through Main's read_inbound", () => {
  test('an owner text read by Main is owed; a hand-off and an outside text are not', async () => {
    const mine = queue('Is the Ferris Quay boat booked?')
    queue('handoff text', { kind: 'handoff', trust: 'agent' })
    queue('buy my stuff', { trust: 'external' })
    await read()
    expect(owed()).toEqual([mine])
  })
  test('a batch read again before it is acknowledged does not owe twice, and an answered one stays answered', async () => {
    const id = queue('Is the Ferris Quay boat booked?')
    const first = await read()
    expect(await callTool(ctx, 'reply', { thread_id: general, text: 'Booked for Friday.' })).toMatchObject({})
    const again = await read() // same batch, still unacknowledged
    expect(again.batch_id).toBe(first.batch_id)
    expect(owed()).toEqual([])
    expect(ctx.seen.debt?.get(id)?.state).toBe('answered')
  })
})

describe('clearing', () => {
  test("a reply in the message's thread clears it", async () => {
    queue('Is the Ferris Quay boat booked?')
    await read()
    await callTool(ctx, 'reply', { thread_id: general, text: 'Booked for Friday.' })
    expect(owed()).toEqual([])
  })
  test('a reply that failed clears nothing', async () => {
    queue('Is the Ferris Quay boat booked?')
    await read()
    const r = await callTool(ctx, 'reply', { thread_id: general, text: '' })
    expect(r.isError).toBe(true)
    expect(owed()).toHaveLength(1)
  })
  test('a reply in another thread clears nothing', async () => {
    queue('Is the Ferris Quay boat booked?', { thread_id: 'side-lane' })
    await read()
    await callTool(ctx, 'reply', { thread_id: general, text: 'Booked for Friday.' })
    expect(owed()).toHaveLength(1)
  })
  test("the seam a card and a page post go through settles the thread's messages", async () => {
    queue('Is the Ferris Quay boat booked?')
    await read()
    ctx.seen.answered(general, ctx.seen.unansweredIds(general))
    expect(owed()).toEqual([])
  })
  test('a message that arrived while the post was being made stays owed', async () => {
    queue('first')
    await read()
    const snapshot = ctx.seen.unansweredIds(general)
    queue('second, sent while the reply uploads')
    await read()
    ctx.seen.answered(general, snapshot)
    expect(owed()).toHaveLength(1)
  })
})

describe('no_answer', () => {
  test("settles the thread's messages without posting anything", async () => {
    const id = queue('thanks!')
    await read()
    let posts = 0
    const durable = ctx.transport.sendDurable.bind(ctx.transport)
    ctx.transport.sendDurable = ((f: Parameters<typeof durable>[0]) => {
      posts++
      return durable(f)
    }) as typeof durable
    const r = await callTool(ctx, 'no_answer', { thread_id: general })
    expect(r.isError).not.toBe(true)
    expect(r.content[0]?.text).toContain('1 message')
    expect(owed()).toEqual([])
    expect(ctx.seen.debt?.get(id)?.state).toBe('no_answer')
    ctx.transport.sendDurable = durable
    expect(posts).toBe(0)
  })
  test('an unknown thread is refused and settles nothing', async () => {
    queue('thanks!')
    await read()
    const r = await callTool(ctx, 'no_answer', { thread_id: 'nowhere-at-all' })
    expect(r.isError).toBe(true)
    expect(owed()).toHaveLength(1)
  })
})

describe('Seen for SDK Main', () => {
  test('read_inbound sends the receipt for each owner message once, even when the batch comes again', async () => {
    const frames: string[] = []
    const sent = ctx.transport.sendEphemeral.bind(ctx.transport)
    ctx.transport.sendEphemeral = (f) => {
      frames.push(JSON.stringify(f))
      return sent(f)
    }
    try {
      const id = queue('Is the Ferris Quay boat booked?')
      await read()
      await read()
      expect(frames.filter((f) => f.includes(id) && f.includes('seen'))).toHaveLength(1)
    } finally {
      ctx.transport.sendEphemeral = sent
    }
  })
})
