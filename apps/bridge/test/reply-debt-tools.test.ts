// The tools around the reply debt (#2058): read_inbound arms a row for Main, a reply or the settle seam of a card clears it, no_answer
// clears it and sends nothing, and Main's read tells the phone "Seen". Real bridge (harness); made-up names and words.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { runCall } from '../src/call-note.ts'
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
})

test('an answer confirms only the messages of its thread that Main was really handed', async () => {
  const asMain = async (run: () => Promise<unknown>, written = true) =>
    void (await runCall({ mainSession: 'one', whenWritten: (mark) => written && mark() }, async () => {
      await run()
      return {}
    }))
  const answer = (text: string) => asMain(() => callTool(ctx, 'reply', { thread_id: general, text }))
  const waiting = () =>
    ctx.store.db
      .query<{ message: string }, []>(
        "SELECT json_extract(notification,'$.meta.message_id') AS message FROM main_inbound ORDER BY id",
      )
      .all()
      .map((r) => r.message)
  const wake = queue('timer', { kind: 'wake', trust: 'system' })
  const other = queue('And the car?', { thread_id: ctx.config.threadIds().find((t) => t !== general) as string })
  const boat = queue('Is the boat booked?')
  await asMain(() => read(), false) // its result never reached Main
  await answer('The list is done.')
  expect(waiting()).toEqual([wake, other, boat])
  await asMain(() => read())
  const newer = queue('One more thing')
  await answer('') // refused
  expect(waiting()).toEqual([wake, other, boat, newer])
  await answer('Booked for Friday.')
  expect(waiting()).toEqual([wake, other, newer])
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
