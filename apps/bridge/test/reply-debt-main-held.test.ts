import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type Harness, startHarness } from './helpers.ts'

const FILE_ID = 'm_B7KBBBBBBBBBBBBBBBBBBBBBBB'
let h: Harness
beforeEach(async () => {
  h = await startHarness()
})
afterEach(async () => {
  await h.stop()
})

const store = (id: string, extra: Record<string, unknown> = {}) =>
  h.bridge.ctx.store.addMessage({
    id,
    thread_id: h.bridge.ctx.config.config.default_thread,
    author: 'owner',
    kind: 'text',
    text: 'Is the Ferris Quay boat booked?',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2026-12-17T10:00:00.000Z',
    ...extra,
  } as never)

test('a file, a message with attachments or one never stored gets no Ask again card at all: the plain row is posted instead (R1-8)', async () => {
  const ctx = h.bridge.ctx
  const thread = ctx.config.config.default_thread
  store(FILE_ID, { kind: 'file', attachments: [{ id: 'md_x' }] })
  store('m_B7KDDDDDDDDDDDDDDDDDDDDDDD', { text: 'Please check the tide table.', attachments: [{ id: 'md_y' }] })
  const cards = () => h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create').length
  const before = cards()
  for (const id of [FILE_ID, 'm_B7KDDDDDDDDDDDDDDDDDDDDDDD', 'm_B7KCCCCCCCCCCCCCCCCCCCCCCC'])
    expect(await ctx.updateResend?.offer({ thread, name: 'General', ids: [id], why: 'unanswered' })).toBe(false)
  expect(cards()).toBe(before)
})
