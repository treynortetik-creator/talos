// A dedicated thread's read_inbound and the reply debt (#2058): the read arms a row for what the owner wrote himself, and a session that was
// given its one more pass in a terminal pane (no typed line carries the words) finds them in read_inbound's note. Real harness; made-up names.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { nudgeLine } from '../src/reply-debt-decide.ts'
import { readInboundTool } from '../src/tools/read-inbound.ts'
import { type Harness, startHarness } from './helpers.ts'

const OWNER = 'm_AAAAAAAAAAAAAAAAAAAAAAAAAA'
const OUTSIDER = 'm_BBBBBBBBBBBBBBBBBBBBBBBBBB'
const HANDOFF = 'm_CCCCCCCCCCCCCCCCCCCCCCCCCC'

let h: Harness
let ctx: Harness['bridge']['ctx']
beforeEach(async () => {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  ctx = h.bridge.ctx
  ctx.worker = { thread: 'trip' }
})
afterEach(async () => {
  ctx.worker = undefined
  await h.stop()
})

const route = (id: string, content: string, meta: Record<string, string> = {}) =>
  h.bridge.router?.store.addRoute({
    message_id: id,
    thread_id: 'trip',
    notification: { content, meta: { message_id: id, thread_id: 'trip', trust: 'owner', kind: 'text', ...meta } },
    woke_at: Date.now(),
    deadline_at: Date.now() + 600_000,
    cold: false,
  })
const read = async () => {
  const r = (await readInboundTool.handler(ctx, {})) as { content: Array<{ text?: string }> }
  return JSON.parse(r.content.map((c) => c.text ?? '').join('')) as { messages: unknown[]; note?: string }
}
const owed = () => ctx.seen.debt?.owed('trip') ?? []

describe('a thread session that reads arms the debt', () => {
  test('the owner message it was handed is owed under its thread; an outsider and a hand-off are not', async () => {
    route(OWNER, 'Is the Ferris Quay boat booked?')
    route(OUTSIDER, 'buy my stuff', { trust: 'external' })
    route(HANDOFF, 'a task', { kind: 'handoff', trust: 'agent', handoff_from: 'main' })
    const got = await read()
    expect(got.messages.length).toBeGreaterThanOrEqual(1)
    expect(owed().map((d) => [d.message_id, d.session, d.thread_id])).toEqual([[OWNER, 'trip', 'trip']])
  })

  test('a reply in the thread settles it, so the next read has nothing to remind of', async () => {
    route(OWNER, 'Is the Ferris Quay boat booked?')
    await read()
    ctx.seen.answered('trip', ctx.seen.unansweredIds('trip'))
    expect(owed()).toEqual([])
    expect((await read()).note).toBe('nothing waiting')
  })
})

describe("the pane nudge: the one more pass's words come back in read_inbound's note", () => {
  test('a nudged row is named in the note when nothing new is waiting; an open one is not', async () => {
    route(OWNER, 'Is the Ferris Quay boat booked?')
    await read()
    expect((await read()).note).toBe('nothing waiting') // read once, not yet nudged
    ctx.seen.debt?.set([OWNER], 'nudged')
    const note = (await read()).note
    expect(note).toBe(nudgeLine(owed(), () => 'Trip'))
    expect(note).toContain('"Is the Ferris Quay boat booked?"')
    expect(note).toContain('call no_answer instead')
  })

  test('once the row is settled the note goes back to the plain words', async () => {
    route(OWNER, 'Is the Ferris Quay boat booked?')
    await read()
    ctx.seen.debt?.set([OWNER], 'nudged')
    ctx.seen.debt?.settle('trip', undefined, 'no_answer')
    expect((await read()).note).toBe('nothing waiting')
  })
})
