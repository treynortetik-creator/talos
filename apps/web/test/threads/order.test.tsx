import type { CardT, MessageT, ThreadT } from '@talos-app/protocol'
import { act, cleanup, renderHook, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { collapseNoticeBursts } from '../../src/features/threads/noticeBursts.ts'
import { SUBTHREADS_OPEN_KEY, setSubThreadsOpen } from '../../src/features/threads/subThreads.ts'
import { orderTimelineRows } from '../../src/features/threads/timelineRows.ts'
import { useTimelineRows } from '../../src/features/threads/useTimelineRows.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

// Issue 2264: one message stamped by a clock that ran ahead must not pull the messages after it under its day.
describe('day heading clock ahead', () => {
  /** Local time on day `d` of December 2026: day headings follow the device's own days. */
  const at = (d: number, h: number, m = 0, s = 0) => new Date(2026, 11, d, h, m, s).toISOString()
  const ms = (iso: string) => Date.parse(iso)
  const msg = (id: string, created_at: string, seq?: number, author: MessageT['author'] = 'agent'): MessageT => ({
    id,
    thread_id: 'a',
    author,
    kind: 'text',
    text: id,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at,
    ...(seq !== undefined ? { seq } : {}),
  })
  const days = (rows: { key: string; at: string }[]) => rows.map((r) => `${r.key} ${new Date(r.at).getDate()}`)

  describe('the thread on screen', () => {
    afterEach(() => {
      cleanup()
      vi.restoreAllMocks()
      vi.useRealTimers()
    })

    it('a window hidden over midnight does not take the replies that landed meanwhile for messages from the future', () => {
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
      vi.setSystemTime(ms(at(10, 23, 30)))
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      const client = setup({})
      client.store.setState((s) => ({ ...s, clockOffset: 0, messages: { a: [msg('early', at(10, 22), 1)] } }))
      const wrapper = ({ children }: { children: ReactNode }) => (
        <ClientProvider client={client}>{children}</ClientProvider>
      )
      const { result } = renderHook(() => useTimelineRows('a'), { wrapper })
      const turn = (state: DocumentVisibilityState) =>
        act(() => {
          visibility.mockReturnValue(state)
          document.dispatchEvent(new Event('visibilitychange'))
        })

      turn('hidden') // the shared clock stops here
      vi.setSystemTime(ms(at(11, 0, 10)))
      act(() =>
        client.store.setState((s) => ({
          ...s,
          messages: {
            a: [...(s.messages.a ?? []), msg('job', at(11, 0, 5), 2), msg('waited', at(10, 23, 58), 3, 'owner')],
          },
        })),
      )
      vi.setSystemTime(ms(at(11, 8)))
      turn('visible')
      expect(days(result.current.rows)).toEqual(['early 10', 'job 11', 'waited 11'])
    })
  })
})

// Dropped-frame security notices (issue 1530): a notice sits by its own time, and a burst of identical ones is one row.
describe('notice order collapse', () => {
  const iso = (h: number, min = 0) => new Date(Date.UTC(2026, 11, 13, h, min)).toISOString()
  const real = (seq: number, h: number, min: number): MessageT => ({
    id: `m_${seq}`,
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: `message ${seq}`,
    format: 'plain',
    attachments: [],
    via: 'app',
    seq,
    created_at: iso(h, min),
  })

  describe('a burst of identical notices is one row', () => {
    const collapsed = (m: MessageT[]) => collapseNoticeBursts(orderTimelineRows(m, []))

    it('two identical agent messages do not collapse: only system notices do', () => {
      const a = { ...real(1, 7, 0), text: 'ok' }
      const b = { ...real(2, 7, 1), text: 'ok' }
      expect(collapsed([a, b])).toHaveLength(2)
    })
  })
})

// A decided or expired card sits where it happened, not pinned under everything; a card still waiting stays last.
describe('timeline card placement', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 9, 31, 12, min)).toISOString()
  const msg = (seq: number, min: number): MessageT => ({
    id: `m_${seq}`,
    thread_id: 'talos',
    author: 'agent',
    kind: 'text',
    text: `message ${seq}`,
    format: 'plain',
    attachments: [],
    via: 'app',
    seq,
    created_at: at(min),
  })
  const keys = (m: MessageT[], c: CardT[]) => orderTimelineRows(m, c).map((r) => r.key)

  describe('timeline card placement', () => {
    it('messages keep seq order even when their clocks disagree', () => {
      const skew = [msg(1, 50), msg(2, 10)]
      expect(keys(skew, [])).toEqual(['m_1', 'm_2'])
    })
  })
})

// Sub-threads in the thread lists: each parent is followed by its sub-threads (the keyboard numbers follow that order), the
// sidebar and the phone menu draw them as an accordion whose open state is remembered per device, a closed parent counts its
// sub-threads' unread replies, and a list without sub-threads draws no chevron column at all.
describe('sub threads', () => {
  afterEach(cleanup)
  beforeEach(() => {
    for (const id of ['trip', 'notes']) setSubThreadsOpen(id, false)
    localStorage.removeItem(SUBTHREADS_OPEN_KEY)
  })

  const t = (id: string, order: number, parent_id?: string) =>
    ({
      id,
      name: id[0]?.toUpperCase() + id.slice(1),
      kind: 'fixed',
      order,
      notify: 'all',
      archived: false,
      created_at: '2026-10-01T00:00:00.000Z',
      ...(parent_id ? { parent_id } : {}),
    }) as ThreadT

  function withThreads(client: FakeClient, threads: ThreadT[], unread: Record<string, number> = {}) {
    client.store.setState((s) => ({
      ...s,
      threads: [...s.threads.filter((x) => x.id === 'inbox' || x.id === 'general'), ...threads],
      unread: { ...s.unread, ...unread },
    }))
  }

  describe('the sidebar accordion', () => {
    it('shows sub-threads under their parent when opened, remembers it, and rolls unread up while closed', async () => {
      const client = setup()
      withThreads(client, [t('trip', 1), t('packing', 2, 'trip'), t('notes', 3)], { packing: 4, trip: 1 })
      renderWith(<Sidebar />, client)
      const toggle = await screen.findByTestId('subthreads-toggle-trip')
      // a 44 x 44 px touch (web-ux audit 2026-11-10 #9), at the right of the row (its place is not measured here)
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(screen.queryByRole('link', { name: /Packing/ })).toBeNull()
      expect(screen.getByRole('link', { name: /Trip/ }).textContent).toContain('5')
      await userEvent.click(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      // the button controls the list it opens (aria-controls)
      const group = document.getElementById(toggle.getAttribute('aria-controls') ?? '') as HTMLElement
      expect(group).toBeTruthy()
      expect(within(group).getByRole('link', { name: /Packing/ }).textContent).toContain('4')
      expect(screen.getByRole('link', { name: /Trip/ }).textContent).not.toContain('5')
      expect(JSON.parse(localStorage.getItem(SUBTHREADS_OPEN_KEY) ?? '[]')).toEqual(['trip'])
      // only parents get a chevron
      expect(screen.queryByTestId('subthreads-toggle-notes')).toBeNull()
    })
  })
})
