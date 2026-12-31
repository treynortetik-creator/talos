// The Mac's disk is full, so its database takes no writes: answers still reach the owner, who is told once, and all is saved later.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { type MessageT, newId } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { replyFrame } from '../src/frames-out.ts'
import { sendRecorded } from '../src/recorded-send.ts'
import { ACK_WAIT_MS, type LiveTransport } from '../src/transport.ts'
import { type Harness, startHarness, systemNotices, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000))
let h: Harness
afterEach(async () => h?.stop())
/** Every write fails, until the function it answers is called. */
function fillDisk(store: object) {
  const full = () => {
    throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL', errno: 13 })
  }
  const names = ['addMessage', 'setSeq', 'outboxAdd', 'outboxAttempt', 'outboxDelete', 'kvSet']
  Object.assign(store, Object.fromEntries(names.map((k) => [k, full])))
  return () => names.forEach((k) => void delete (store as Record<string, unknown>)[k])
}

test('on a full disk a waiting answer and a new one go out, the owner is told once, and both are saved when there is room', async () => {
  h = await startHarness()
  const store = h.bridge.ctx.store
  const m = { id: newId('m'), thread_id: 'general', author: 'agent', kind: 'text', text: 'The waiting answer.' }
  const rest = { format: 'plain', attachments: [], via: 'app', created_at: new Date().toISOString() }
  const frame = replyFrame(Date.now(), { ...m, ...rest } as MessageT)
  store.addMessage(frame.message)
  store.outboxAdd(frame.id, 'reply', JSON.stringify(frame), Date.now())
  const makeRoom = fillDisk(store)
  await h.bridge.poll()
  await h.relay.expectFrame('reply', (f) => f.id === frame.id, { direction: 'from_bridge' })
  const res = await h.bridge.callTool('reply', { thread_id: 'general', text: 'The new answer.' })
  expect(res.isError, res.content[0]?.text).toBeFalsy()
  const fresh = await h.relay.expectFrame('reply', (f) => f.message.text === 'The new answer.', {
    direction: 'from_bridge',
  })
  await h.bridge.poll()
  // the server is away too: nothing went out or was kept, so the agent must not hear "queued"
  const client = h.bridge.client as unknown as Record<string, unknown>
  client.send = () => false
  expect((await h.bridge.callTool('reply', { thread_id: 'general', text: 'Not sent.' })).isError).toBe(true)
  delete client.send
  // another session's send whose answer was lost says so, not that the disk is full
  const lost = { store, log: h.bridge.ctx.log, transport: { sendDurable: () => Promise.reject(new Error('lost')) } }
  await expect(sendRecorded(lost as never, frame)).rejects.toThrow('lost')
  expect(systemNotices(h)).toEqual(["Your Mac's disk is full. Free up some space, then try again."])
  makeRoom()
  await h.bridge.poll()
  await waitFor(() => store.outboxCount() === 0, 3000, 'nothing left to send')
  await waitFor(() => store.getMessage(fresh.message.id)?.seq !== undefined, 3000, 'the new answer in the history')
  expect(store.getMessage(m.id)?.seq).toBeDefined()
})

test('on a full disk and a slow line replies are queued in honest words, in order; with the line gone, never queued', async () => {
  const clock = fakeClock()
  h = await startHarness({ clock })
  const { store, transport } = h.bridge.ctx
  const { client, http } = transport as unknown as { client: object; http: object }
  let sent: string[] = []
  Object.assign(client, { send: (f: { message?: MessageT }) => sent.push(f.message?.text ?? '') > 0 })
  Object.assign(http, { post: () => Promise.reject(new Error('down')) })
  const say = async (text: string, connected: boolean) => {
    const r = h.bridge.callTool('reply', { thread_id: 'general', text })
    await waitFor(() => sent.includes(text), 3000, 'the reply on the line')
    Object.defineProperty(client, 'connected', { value: connected, configurable: true })
    clock.advance(1500)
    if (!connected) setTimeout(() => clock.advance(ACK_WAIT_MS), 20)
    return (await r).content[0]?.text
  }
  const makeRoom = fillDisk(store)
  for (const text of ['1', '2']) expect(await say(text, true)).toMatch(/^queued .* not saved because the disk is full/)
  expect(await say('3', false)).toContain('It may or may not have gone')
  makeRoom()
  sent = []
  for (let i = 0; i < 50; i++) (transport as LiveTransport).flushOutbox() // never acked: kept however often it is sent
  expect(sent.filter((s) => s.length === 1).slice(0, 4)).toEqual(['1', '2', '1', '2']) // 3 is its sender's to repeat
  expect(store.outboxCount()).toBe(2)
})
