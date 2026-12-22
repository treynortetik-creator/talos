// A thread archived with unread replies, then deleted, comes back into the app icon's number.
import type { AgentConfigT } from '@talos-app/protocol'
import { type FakeBridge, t, waitFor } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'

vi.setConfig({ testTimeout: t(90_000) })

let r: TestRelay
afterEach(async () => {
  await r?.stop()
})
const SUB = { endpoint: 'https://push.example.com/send/deleted-thread', keys: { p256dh: 'a', auth: 'b' } }
const thread = (id: string, over = {}) => ({
  id,
  name: id,
  icon: '💬',
  kind: 'fixed' as const,
  order: 5,
  notify: 'all' as const,
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...over,
})
let rev = 1
async function config(b: FakeBridge, over: Partial<AgentConfigT>) {
  rev++
  const want = rev
  b.send({
    type: 'config.sync',
    config: { ...DEFAULT_AGENT_CONFIG, quiet_window: null, ...over, rev: want },
    rev: want,
  })
  await waitFor(() => r.runtime.hub.agentConfig()?.rev === want, 3000, 'config')
}
const badges = () =>
  r.transport.sent.filter((s) => s.payload.talos.kind === 'reply').map((s) => s.payload.notification.app_badge)

it('unread replies of a deleted thread are not in the app icon number', async () => {
  r = await startTestRelay()
  r.runtime.store.putSub(SUB)
  const b = await kit(r).bridge({ autoReply: false }).connect()
  await config(b, { threads: [thread('general', { order: 0 }), thread('old')] })
  for (let i = 0; i < 4; i++) b.reply('old', `words ${i}`)
  await waitFor(() => badges().length === 4, 5000, 'pushes for old')

  // archived: its unread leaves the number (O21)
  await config(b, { threads: [thread('general', { order: 0 }), thread('old', { archived: true })] })
  b.reply('general', 'one')
  await waitFor(() => badges().length === 5, 5000, 'push while archived')
  expect(badges().at(-1)).toBe(1)

  // deleted for good: exactly what the Mac sends after the owner's delete
  await config(b, { threads: [thread('general', { order: 0 })], deleted_threads: ['old'] } as Partial<AgentConfigT>)
  b.reply('general', 'two')
  await waitFor(() => badges().length === 6, 5000, 'push after delete')
  expect(badges().at(-1)).toBe(2)
})

it('a thread marked unread by hand, then deleted, is not counted for good', async () => {
  r = await startTestRelay()
  r.runtime.store.putSub(SUB)
  const k = kit(r)
  const b = await k.bridge({ autoReply: false }).connect()
  const phone = await k.connectedApp()
  await config(b, { threads: [thread('general', { order: 0 }), thread('old')] })
  // no reply of this thread is in the relay's 7-day buffer: Mark unread on its row keeps a flag instead
  phone.send({ type: 'thread.unread', thread_id: 'old' })
  await phone.expectFrame('thread.unread', (f) => f.count === 1)
  await config(b, { threads: [thread('general', { order: 0 }), thread('old', { archived: true })] })
  await config(b, { threads: [thread('general', { order: 0 })], deleted_threads: ['old'] } as Partial<AgentConfigT>)
  // no buffered event is behind it, so no sweep ever takes it away
  r.runtime.store.sweep({ bufferMs: -1, dedupMs: 0 })
  const again = await k.connectedApp()
  expect(again.rec.of('ready', 'in')[0]?.unread).toEqual({})
})

it('nothing puts a deleted thread back: a stale device marking it unread, or a late reply', async () => {
  r = await startTestRelay()
  r.runtime.store.putSub(SUB)
  const k = kit(r)
  const b = await k.bridge({ autoReply: false }).connect()
  const phone = await k.connectedApp()
  await config(b, { threads: [thread('general', { order: 0 }), thread('old', { archived: true })] })
  b.reply('old', 'before')
  await waitFor(() => r.runtime.store.unreadByThread().old === 1, 3000, 'unread')
  await config(b, { threads: [thread('general', { order: 0 })], deleted_threads: ['old'] } as Partial<AgentConfigT>)
  expect(r.runtime.store.unreadByThread()).toEqual({})

  phone.send({ type: 'thread.unread', thread_id: 'old' })
  // the sender showed one unread at once: it is told the thread is read, not left with a count nothing clears
  await phone.expectFrame('thread.read', (f) => f.thread_id === 'old')
  expect(r.runtime.store.unreadByThread()).toEqual({})

  b.reply('old', 'late')
  b.reply('general', 'one')
  await waitFor(() => r.runtime.store.unreadByThread().general === 1, 3000, 'the reply after it')
  expect(r.runtime.store.unreadByThread()).toEqual({ general: 1 })
})

it('clears only the deleted ids: other threads, unknown ones and a listed one keep their unread', async () => {
  r = await startTestRelay()
  const b = await kit(r).bridge({ autoReply: false }).connect()
  await config(b, { threads: [thread('general', { order: 0 }), thread('old'), thread('back')] })
  for (const t of ['general', 'old', 'back', 'unknown']) b.reply(t, 'words')
  await waitFor(() => Object.keys(r.runtime.store.unreadByThread()).length === 4, 3000, 'unread')
  // merely missing from the config is not deleted
  await config(b, { threads: [thread('general', { order: 0 }), thread('back')] })
  expect(r.runtime.store.unreadByThread()).toEqual({ general: 1, old: 1, back: 1, unknown: 1 })
  // `back` is listed again (a restored config.json): the owner can see it, so its unread stays
  const over = { threads: [thread('general', { order: 0 }), thread('back')], deleted_threads: ['old', 'back'] }
  await config(b, over as Partial<AgentConfigT>)
  expect(r.runtime.store.unreadByThread()).toEqual({ general: 1, back: 1, unknown: 1 })
})

it('a thread deleted before this relay knew to clear it is cleared at the next start, with no new config', async () => {
  r = await startTestRelay()
  const b = await kit(r).bridge({ autoReply: false }).connect()
  await config(b, {
    threads: [thread('general', { order: 0 })],
    deleted_threads: ['old', 'flag'],
  } as Partial<AgentConfigT>)
  b.reply('general', 'one')
  b.reply('old', 'words')
  await waitFor(() => r.runtime.store.maxSeq() >= 3, 3000, 'stored')
  // what the relay before this one left behind
  const { store } = r.runtime
  store.db.prepare("update core_events set counts_unread = 1 where thread_id = 'old'").run()
  store.setState('manual_unread:flag', '1')
  expect(store.unreadByThread()).toEqual({ general: 1, old: 1, flag: 1 })
  await r.stopKeepData()
  r = await startTestRelay({ dir: r.dir, bridgeKey: r.bridgeKey })
  expect(r.runtime.store.unreadByThread()).toEqual({ general: 1 })
})
