// Quiet threads: one nobody has used for a week is listed in a folded group at the end of the thread lists, and a new
// message brings it back. The main thread, and any thread that waits for the owner or is at work, always stays in the list.
import type { CardT, MessageT, ThreadT, WorkersStatusT } from '@talos-app/protocol'
import { act, cleanup, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { QUIET_OPEN_KEY, quietThreadIds, setQuietOpen } from '../../src/features/threads/quietThreads.ts'
import { setSidebarCollapsed } from '../../src/features/threads/sidebarPref.ts'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { workingThreads } from '../../src/features/threads/workingThreads.tsx'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'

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
  it('a week without a message, and not a moment before', () => {
    expect(quietThreadIds(state(8), NOW)).toEqual(['trip'])
    expect(quietThreadIds(state(6.9), NOW)).toEqual([])
  })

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
    // whatever came after the failed message, and wherever it sits: the app's own note about it is a later row
    ...(['system', 'agent', 'owner'] as const).flatMap((author): Array<[string, object]> => {
      const later = [msg('trip', 8.9, { author }), msg('trip', 8.8, { author })]
      const mine = msg('trip', 9, { author: 'owner' })
      const lost = { ...mine, receipt: 'not_delivered' as const }
      return [
        [
          `an unsent message, then ${author} rows`,
          { messages: { trip: [mine, ...later] }, unsent: new Set([mine.id]) },
        ],
        [`a lost message, then ${author} rows`, { messages: { trip: [lost, ...later] } }],
        [`a lost message between ${author} rows`, { messages: { trip: [msg('trip', 20), lost, ...later] } }],
      ]
    }),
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

/** General (the main thread), then Trip (quiet), then Notes (used yesterday). */
function world(): FakeClient {
  const client = setup()
  client.store.setState((s) => ({
    ...s,
    threads: [...s.threads.filter((x) => x.id === 'inbox' || x.id === 'general'), t('trip', 2), t('notes', 3)],
    messages: { ...s.messages, trip: [msg('trip', 9)], notes: [msg('notes', 1)] },
    unread: {},
  }))
  return client
}
const arrives = (client: FakeClient) =>
  act(() => client.store.setState((s) => ({ messages: { ...s.messages, trip: [msg('trip', 9), msg('trip', 0)] } })))

describe.each([
  ['the sidebar', <Sidebar key="s" />],
  ['the phone menu', <PhoneChrome key="p" />],
  ['the Threads tab', <ThreadList key="t" />],
])('%s', (where, ui) => {
  const show = (client: FakeClient, path = '/') => {
    if (where === 'the phone menu') {
      window.matchMedia = ((q: string) => ({
        matches: true,
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia
      renderWith(ui, client, path)
      act(() => usePhonePanel.getState().set('menu'))
    } else renderWith(ui, client, path)
  }
  const real = window.matchMedia
  afterEach(() => {
    act(() => usePhonePanel.getState().set(null))
    window.matchMedia = real
  })
  const row = (name: RegExp) => screen.queryByRole('link', { name })

  it('folds a quiet thread away at the end, opens on a tap and remembers it', async () => {
    show(world())
    const toggle = await screen.findByRole('button', { name: 'Show 1 quiet thread' })
    expect(toggle.textContent).toBe('1')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(row(/Trip/)).toBeNull()
    const notes = row(/Notes/) as HTMLElement
    expect(notes.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await userEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const group = document.getElementById(toggle.getAttribute('aria-controls') ?? '') as HTMLElement
    expect(within(group).getByRole('link', { name: /Trip/ })).toBeTruthy()
    expect(localStorage.getItem(QUIET_OPEN_KEY)).toBe('1')
  })

  it('a new message brings it back to its place, and the group goes', async () => {
    const client = world()
    show(client)
    await screen.findByRole('button', { name: 'Show 1 quiet thread' })
    arrives(client)
    const trip = row(/Trip/) as HTMLElement
    expect(trip.compareDocumentPosition(row(/Notes/) as HTMLElement) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('button', { name: /quiet/ })).toBeNull()
  })
})

it('marked as working: a session in a turn; none with the Mac offline', () => {
  const threads = [{ thread_id: 'notes', state: 'busy', turn_started_at: ago(0) }]
  const status = { supported: true, supervisor_online: true, threads } as unknown as WorkersStatusT
  expect([true, false].map((on) => [...workingThreads(status, undefined, on, NOW)])).toEqual([['notes'], []])
})
