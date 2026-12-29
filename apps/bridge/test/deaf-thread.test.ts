import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import { readInbound, workerStoreOf } from '../src/tools/read-inbound.ts'
import { type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function hub() {
  h = await startHarness({
    config: (c) => ({
      ...c,
      threads: [...c.threads, { ...c.threads[0]!, id: 'trip', name: 'Trip', order: 5, session: 'dedicated' }],
      dedicated: { enabled: true } as never,
    }),
  })
  return h
}
const owner = (id: string): Notification => ({
  content: 'Book it',
  meta: { message_id: id, thread_id: 'trip', kind: 'text', trust: 'owner' } as Notification['meta'],
})

test('a Main claim made later in the same millisecond appears on the next inbound read, once', async () => {
  const hh = await hub()
  const { fakeClock } = await import('@talos-app/testkit')
  const ctx = { ...hh.bridge.ctx, clock: fakeClock() }
  const store = workerStoreOf(ctx)
  const now = ctx.clock.now()
  const mainTakes = (id: string) => {
    store.addRoute({
      message_id: id,
      thread_id: 'trip',
      notification: owner(id),
      woke_at: now,
      deadline_at: now,
      cold: false,
    })
    expect(store.claim(id, 'main', now)).toBe(true)
  }
  const handled = () => readInbound(ctx, 'trip').already_handled_by_main
  expect(handled()).toEqual([])
  mainTakes('m-first')
  expect(handled()).toEqual(['m-first'])
  // another one in the same millisecond, after that was reported: only the new one
  mainTakes('m-second')
  expect(handled()).toEqual(['m-second'])
  expect(handled()).toEqual([])
})
