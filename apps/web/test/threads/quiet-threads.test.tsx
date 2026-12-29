// Quiet threads: one nobody has used for a week is listed in a folded group at the end of the thread lists, and a new
// message brings it back. The main thread, and any thread that waits for the owner or is at work, always stays in the list.
import type { CardT, MessageT, ThreadT, WorkersStatusT } from '@talos-app/protocol'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { QUIET_OPEN_KEY, quietThreadIds, setQuietOpen } from '../../src/features/threads/quietThreads.ts'
import { setSidebarCollapsed } from '../../src/features/threads/sidebarPref.ts'
import { makeCard } from '../cards/helpers.tsx'

const DAY = 86_400_000
const NOW = Date.now()
const ago = (days: number) => new Date(NOW - days * DAY).toISOString()

const t = (id: string, order: number, over: Partial<ThreadT> = {}): ThreadT => ({
  id,
  name: id[0]?.toUpperCase() + id.slice(1),
  kind: 'fixed',
  order,
  notify: 'all',
  archived: false,
  created_at: ago(90),
  ...over,
})
const msg = (thread_id: string, days: number, over: Partial<MessageT> = {}): MessageT => ({
  id: `m_${thread_id}_${days}`,
  thread_id,
  author: 'agent',
  kind: 'text',
  format: 'plain',
  text: `Hello from ${thread_id}`,
  attachments: [],
  via: 'app',
  seq: 1000 - days,
  created_at: ago(days),
  ...over,
})

/** `trip` was last used `days` ago; every case below changes one thing about it. */
const state = (days: number, over: Partial<Parameters<typeof quietThreadIds>[0]> = {}) => ({
  threads: [t('general', 0), t('trip', 1)],
  messages: { general: [msg('general', 30)], trip: [msg('trip', days)] },
  unread: {},
  statuses: {},
  cards: [] as CardT[],
  mainThread: 'general',
  workers: undefined,
  unsent: new Set<string>(),
  ...over,
})
const status = (s: 'idle' | 'working' | 'needs_you' | 'queued', days: number) => ({
  trip: { thread_id: 'trip', state: s, since: ago(days) },
})
const session = (item: Record<string, unknown>) =>
  ({ threads: [{ thread_id: 'trip', state: 'parked', ...item }] }) as unknown as WorkersStatusT

describe('which threads are quiet', () => {
  it('never the main thread, the Inbox, or anything before the settings that name the main thread arrive', () => {
    expect(quietThreadIds(state(8, { mainThread: 'trip' }), NOW)).toEqual(['general'])
    expect(quietThreadIds(state(8, { threads: [t('trip', 1, { kind: 'system' })] }), NOW)).toEqual([])
    expect(quietThreadIds(state(8, { mainThread: undefined }), NOW)).toEqual([])
  })

  it.each([
    ['an unread reply', { unread: { trip: 1 } }],
    ['the agent marked it as waiting', { statuses: status('needs_you', 9) }],
    ['a card waits', { cards: [makeCard({ thread_id: 'trip', created_at: ago(9) })] }],
    ['its session waits', { workers: session({ needs_you: { kind: 'login', since: ago(9) } }) }],
    ['its session failed', { workers: session({ state: 'failed', error: 'crash_loop' }) }],
    ['the agent is at work', { statuses: status('working', 0) }],
    ['its session is at work', { workers: session({ state: 'busy' }) }],
    ['its session will wake itself', { workers: session({ wakes_total: 1 }) }],
    ['a message did not go through', { messages: { trip: [msg('trip', 9, { receipt: 'not_delivered' })] } }],
    ['a message is not sent yet', { unsent: new Set(['m_trip_9']) }],
    // its own note about it is a later row
    [
      'a lost message, then other rows',
      { messages: { trip: [msg('trip', 9, { receipt: 'not_delivered' }), msg('trip', 8.9)] } },
    ],
  ])('not while something is open: %s', (_why, over) => {
    expect(quietThreadIds(state(9, over), NOW)).toEqual([])
  })
})

afterEach(cleanup)
beforeEach(() => {
  setQuietOpen(false)
  setSidebarCollapsed(false)
  localStorage.removeItem(QUIET_OPEN_KEY)
})
