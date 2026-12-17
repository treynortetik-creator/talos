// A passing store error while the outbox is flushed must not be taken for an unreadable row.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { type MessageT, newId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { replyFrame } from '../src/frames-out.ts'
import type { LiveTransport } from '../src/transport.ts'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000))
let h: Harness
afterEach(async () => h?.stop())

test('a reply whose attempt count cannot be written once (database busy) is kept and sent later, not dropped', async () => {
  h = await startHarness()
  const store = h.bridge.ctx.store
  const m = {
    id: newId('m'),
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: 'Here is the answer you asked for.',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date().toISOString(),
  } as MessageT
  const frame = replyFrame(Date.now(), m)
  // queued while the relay was away: in the history and in the outbox
  store.addMessage(m)
  store.outboxAdd(frame.id, 'reply', JSON.stringify(frame), Date.now())
  // one passing failure of the attempt counter's UPDATE (another process held the write lock past busy_timeout)
  const real = store.outboxAttempt.bind(store)
  let failures = 1
  store.outboxAttempt = (id: string) => {
    if (failures-- > 0) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY', errno: 5 })
    real(id)
  }
  const before = h.notes.length
  ;(h.bridge.ctx.transport as LiveTransport).flushOutbox()
  // timing-ok: let any drop notice land
  await sleep(300)
  // the reply is a well-formed frame: it must still be owed to the owner, and still in the Mac's history
  expect(store.outboxGet(frame.id)).toBeDefined()
  expect(store.getMessage(m.id)?.text).toBe('Here is the answer you asked for.')
  expect(h.notes.slice(before).some((n) => n.content.includes('could not be read back from the queue'))).toBe(false)
  // and the next flush delivers it
  ;(h.bridge.ctx.transport as LiveTransport).flushOutbox()
  await h.relay.expectFrame('reply', (f) => f.id === frame.id, { direction: 'from_bridge' })
  await waitFor(() => store.outboxGet(frame.id) === undefined, 3000, 'acked')
})
