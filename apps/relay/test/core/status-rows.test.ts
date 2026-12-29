// What a device is told about a thread: working, needs you, read, answered.

import { afterEach, expect, it } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString()
const needsYou = (since = iso(), thread_id = 'general') => ({
  type: 'status',
  thread_id,
  state: 'needs_you',
  label: 'Which hotel?',
  since,
})
const rowOf = (id = 'general') => (relay as TestRelay).runtime.store.getStatus(id)

async function start() {
  relay = await startTestRelay()
  const r = relay
  const bridge = await kit(r).bridge({ verifyOwner: false, autoReply: false }).connect()
  return { r, bridge }
}

it('the same message sent again (its ack was lost) does not clear what the agent asked after it', async () => {
  const { r, bridge } = await start()
  const app = await kit(r).connectedApp()
  const sent = await app.sendMessage('general', 'the first one')
  await app.expectFrame('ack', (f) => f.ref === sent.id)
  bridge.send(needsYou())
  await app.expectFrame('status', (f) => f.state === 'needs_you')
  const mark = app.rec.frames.length
  app.send(sent)
  await app.expectFrame('ack', (f) => f.ref === sent.id, { since: mark })
  expect(rowOf()?.state).toBe('needs_you')
})
it('a thread.read past the newest seq stops at it, for the other devices too, so later replies count', async () => {
  relay = await startTestRelay()
  const r = relay
  const k = kit(r)
  const a = await k.connectedApp()
  const b = await k.connectedApp()
  const bridge = await k.bridge().connect()
  bridge.reply('general', 'seen')
  await a.expectFrame('reply', (f) => f.message.text === 'seen')
  const top = r.runtime.store.maxSeq()
  a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: top + 1000 })
  const forwarded = await b.expectFrame('thread.read')
  bridge.reply('general', 'not read yet')
  await a.expectFrame('reply', (f) => f.message.text === 'not read yet')
  const ready = (await k.connectedApp()).rec.of('ready', 'in')[0]
  expect(ready?.unread).toEqual({ general: 1 })
  expect(ready?.read_upto).toEqual({ general: top })
  expect(forwarded.up_to_seq).toBe(top)
})
