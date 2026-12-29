import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { type MessageT, newId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { replyFrame } from '../src/frames-out.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(130_000)) // HARNESS_START_MS + 60 s, written out: the timing lint cannot read an imported constant
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

/** A reply the relay never acked, as one written while the link was down leaves it. */
function holdReply(x: Harness): string {
  const m = {
    id: newId('m'),
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: 'Done.',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date().toISOString(),
  } as MessageT
  const frame = replyFrame(Date.now(), m)
  x.bridge.ctx.store.addMessage(m)
  x.bridge.ctx.store.outboxAdd(frame.id, 'reply', JSON.stringify(frame), Date.now())
  return frame.id
}

test('a status failure on reconnect does not hold a reply back', async () => {
  const x = await startHarness()
  h = x
  const router = x.bridge.router as unknown as { status: () => never }
  router.status = () => {
    throw new Error('disk busy')
  }
  const id = holdReply(x)
  x.relay.dropBridge()
  await waitFor(() => x.bridge.ctx.store.outboxGet(id) === undefined, 15_000, 'the held reply acked')
  expect(x.relay.frames.some((f) => f.direction === 'from_bridge' && f.frame.id === id)).toBe(true)
})
