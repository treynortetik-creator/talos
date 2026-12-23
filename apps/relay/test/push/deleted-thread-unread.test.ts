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
