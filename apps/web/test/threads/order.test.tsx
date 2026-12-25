import type { CardT, MessageT, ThreadT } from '@talos-app/protocol'
import { act, cleanup, renderHook, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newArrivals, seenOf } from '../../src/features/threads/jumpToLatest.ts'
import { reorderThreads, wireThreads } from '../../src/features/threads/manage/useThreadPatch.ts'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { newestMessage } from '../../src/features/threads/newestMessage.ts'
import { collapseNoticeBursts } from '../../src/features/threads/noticeBursts.ts'
import {
  groupSubThreads,
  inDrawnOrder,
  SUBTHREADS_OPEN_KEY,
  setSubThreadsOpen,
} from '../../src/features/threads/subThreads.ts'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { orderTimelineRows, rewoundMessages } from '../../src/features/threads/timelineRows.ts'
import { useTimelineRows } from '../../src/features/threads/useTimelineRows.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { shortAge } from '../../src/lib/format.ts'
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

  describe('a message stamped too far ahead', () => {
    const now = ms(at(10, 12))

    it('leaves the stored messages after it under their own day', () => {
      const list = [
        msg('a', at(10, 9), 1),
        msg('ahead', at(12, 9), 2),
        msg('b', at(10, 10), 3),
        msg('c', at(10, 11), 4),
      ]
      expect(days(orderTimelineRows(list, [], now))).toEqual(['a 10', 'ahead 12', 'b 10', 'c 10'])
    })
  })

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

// Jump-to-latest bookkeeping: the new-message count and the labels.
describe('jump to latest', () => {
  // spec "o:c@7": owner row, key c, seq 7; no @ = no seq yet
  const rows = (...specs: string[]) =>
    specs.map((sp) => {
      const m = /^(o:)?([^@]+)(?:@(\d+))?$/.exec(sp) as RegExpExecArray
      return { key: m[2] as string, author: m[1] ? 'owner' : 'agent', seq: m[3] ? Number(m[3]) : undefined }
    })
  const known = (...specs: string[]) => seenOf(rows(...specs))

  describe('newArrivals', () => {
    it('counts rows whose key and seq are new', () => {
      expect(newArrivals(known('a@1', 'b@2', 'c@3'), rows('a@1', 'b@2', 'c@3', 'd@4', 'e@5'))).toBe(2)
    })
  })
})

// #1749: the Threads row shows the newest message by the thread view's order, not the last one in the store. The app's
// own notice (no seq, an older time) is stored after every numbered row; the row must not read it as the latest message.
describe('list newest message', () => {
  const base = {
    thread_id: 'general',
    kind: 'text' as const,
    format: 'plain' as const,
    attachments: [],
    via: 'app' as const,
  }
  const notice: MessageT = {
    ...base,
    id: 'm_notice',
    author: 'system',
    text: 'A message failed its security check and was dropped',
    created_at: '2030-01-01T10:00:00.000Z',
  }
  const reply: MessageT = {
    ...base,
    id: 'm_reply',
    author: 'agent',
    text: 'Here is the newer reply',
    seq: 7,
    created_at: '2030-01-03T10:00:00.000Z',
  }

  it('the row shows the newer reply, not the older notice stored after it, at phone width', () => {
    Object.defineProperty(window, 'innerWidth', { value: 393, configurable: true })
    const client = setup()
    client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [reply, notice] } }))
    renderWith(<ThreadList />, client, '/threads')
    const row = screen.getByTestId('thread-row-general')
    expect(row.textContent).toContain('Here is the newer reply')
    expect(row.textContent).not.toContain('security check')
    expect(row.textContent).toContain(shortAge(reply.created_at))
  })
})

// Dropped-frame security notices (issue 1530): a notice sits by its own time, and a burst of identical ones is one row.
describe('notice order collapse', () => {
  const DROPPED = 'A message failed its security check and was dropped.'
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
  /** What addSystemRow makes: no seq, so it is a local row. */
  const notice = (id: string, h: number, min: number, text = DROPPED): MessageT => ({
    id: `m_${id}`,
    thread_id: 'general',
    author: 'system',
    kind: 'text',
    text,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: iso(h, min),
  })
  const keys = (m: MessageT[]) => orderTimelineRows(m, []).map((r) => r.key)

  describe('the audio of a reply that came after its text', () => {
    const audio = (seq: number, of: string): MessageT => {
      const { text: _text, ...row } = real(seq, 7, seq)
      const file = { media_id: 'x_1', kind: 'audio', role: 'voice_reply' }
      const attachments = [file] as unknown as MessageT['attachments']
      return { ...row, kind: 'file', reply_to: of, attachments }
    }

    it('is drawn in the row of its text, also after a newer message; without its text it is a row of its own', () => {
      const list = [real(1, 7, 1), real(2, 7, 2), audio(3, 'm_1')]
      const rows = orderTimelineRows(list, [])
      expect(rows.map((r) => [r.key, r.message?.attachments.length])).toEqual([
        ['m_1', 1],
        ['m_2', 0],
      ])
      expect(orderTimelineRows(list, [])[0]?.message).toBe(rows[0]?.message) // the same object: not drawn again
      expect(newestMessage(list)?.id).toBe('m_2')
      expect(keys([real(2, 7, 2), audio(3, 'm_1')])).toEqual(['m_2', 'm_3'])
    })
  })

  describe('a notice sorts by its own time', () => {
    it('a notice for an old frame, created late, is drawn above the newer messages', () => {
      const rows = [real(1, 7, 19), real(2, 7, 25), real(3, 7, 27), notice('e1', 3, 5), notice('e2', 6, 56)]
      expect(keys(rows)).toEqual(['m_e1', 'm_e2', 'm_1', 'm_2', 'm_3'])
    })
  })

  describe('a burst of identical notices is one row', () => {
    const twelve = Array.from({ length: 12 }, (_, i) => notice(`e${i}`, 3 + Math.floor(i / 3), (i % 3) * 20))
    const collapsed = (m: MessageT[]) => collapseNoticeBursts(orderTimelineRows(m, []))

    it('12 identical adjacent notices draw as one row with a count of 12', () => {
      const rows = collapsed([...twelve, real(1, 7, 19)])
      expect(rows.map((r) => [r.key, r.repeat])).toEqual([
        ['m_e0', 12],
        ['m_1', undefined],
      ])
    })

    it('two identical agent messages do not collapse: only system notices do', () => {
      const a = { ...real(1, 7, 0), text: 'ok' }
      const b = { ...real(2, 7, 1), text: 'ok' }
      expect(collapsed([a, b])).toHaveLength(2)
    })
  })
})

// Issue 920: two owner messages queued offline keep the order Send was pressed, even if the clock moved back between.
describe('offline clock order', () => {
  const iso = (h: number, min = 0) => new Date(Date.UTC(2026, 11, 13, h, min)).toISOString()
  const queued = (id: string, h: number, min: number): MessageT => ({
    id,
    thread_id: 'general',
    author: 'owner',
    kind: 'text',
    text: id,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: iso(h, min),
  })

  describe('queued owner messages after a clock rollback', () => {
    it('keeps send order when the second has an earlier timestamp', () => {
      const rows = orderTimelineRows([queued('first', 10, 5), queued('correction', 10, 4)], [])
      expect(rows.map((r) => r.key)).toEqual(['first', 'correction'])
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
  const card = (id: string, min: number, state: CardT['state']): CardT =>
    ({ id, thread_id: 'talos', created_at: at(min), expires_at: '2099-01-01T00:00:00.000Z', state }) as CardT
  const keys = (m: MessageT[], c: CardT[]) => orderTimelineRows(m, c).map((r) => r.key)
  const stored = [msg(1, 0), msg(2, 10), msg(3, 20), msg(4, 30)]

  describe('timeline card placement', () => {
    it.each(['done', 'failed', 'expired', 'superseded'] as const)(
      'a %s card with no message goes by created_at among the stored rows',
      (state) => {
        expect(keys(stored, [card('c_x', 15, state)])).toEqual(['m_1', 'm_2', 'c_x', 'm_3', 'm_4'])
      },
    )

    it('a pending card past its expiry is no longer waiting on the owner and is placed in the past', () => {
      const lapsed = { ...card('c_e', 15, 'pending'), expires_at: at(16) }
      const live = orderTimelineRows(stored, [lapsed], Date.parse(at(10)))
      const gone = orderTimelineRows(stored, [lapsed], Date.parse(at(60)))
      expect(live.map((r) => r.key)).toEqual(['m_1', 'm_2', 'm_3', 'm_4', 'c_e'])
      expect(gone.map((r) => r.key)).toEqual(['m_1', 'm_2', 'c_e', 'm_3', 'm_4'])
    })

    it('a card still waiting on the owner stays at the bottom, however old', () => {
      expect(keys(stored, [card('c_p', 5, 'pending')])).toEqual(['m_1', 'm_2', 'm_3', 'm_4', 'c_p'])
    })

    it('messages keep seq order even when their clocks disagree', () => {
      const skew = [msg(1, 50), msg(2, 10)]
      expect(keys(skew, [])).toEqual(['m_1', 'm_2'])
    })

    it('an optimistic message with no seq stays after the stored rows', () => {
      const optimistic = { ...msg(9, 5), id: 'm_local' } as MessageT
      delete (optimistic as { seq?: number }).seq
      expect(keys([...stored, optimistic], [card('c_x', 15, 'done')])).toEqual([
        'm_1',
        'm_2',
        'c_x',
        'm_3',
        'm_4',
        'm_local',
      ])
    })

    it('keeps the first pending card targeted by Needs You between its stored message neighbors', () => {
      const first = card('c_first', 5, 'pending')
      const second = card('c_second', 25, 'pending')
      const firstRow = { ...msg(2, 5), id: 'm_first_card', kind: 'card', card_id: first.id } as MessageT
      const secondRow = { ...msg(4, 25), id: 'm_second_card', kind: 'card', card_id: second.id } as MessageT
      const messages = [msg(5, 30), secondRow, msg(1, 0), firstRow, msg(3, 20)]
      const rows = orderTimelineRows(messages, [first, second], Date.parse(at(30)))
      expect(rows.map((r) => r.key)).toEqual(['m_1', 'm_first_card', 'm_3', 'm_second_card', 'm_5'])
      expect(rows[1]).toMatchObject({ at: firstRow.created_at, message: { card_id: first.id, seq: 2 } })
    })

    it('a card that has its own message is not shown twice', () => {
      const row = { ...msg(7, 15), id: 'm_card', kind: 'card', card_id: 'c_x' } as MessageT
      expect(keys([...stored, row], [card('c_x', 15, 'done')]).filter((k) => k === 'c_x')).toEqual([])
    })
  })

  it('keeps messages between each rewind point and its notice grey after the chat continues', () => {
    const messages = [
      msg(1, 0),
      msg(2, 1),
      msg(3, 2),
      { ...msg(4, 3), author: 'system', rewind_after_seq: 1 },
      msg(5, 4),
      msg(6, 5),
      { ...msg(7, 6), author: 'system', rewind_after_seq: 5 },
      msg(8, 7),
    ] as MessageT[]
    expect([...rewoundMessages(messages)]).toEqual(['m_2', 'm_3', 'm_6'])
    expect(messages).toHaveLength(8)
  })
})

// Pure parts of thread management (docs/THREADS.md): palette contrast, icon resolution, reorder maths.
describe('manage', () => {
  describe('reorder', () => {
    it('reorderThreads fills the moved threads into their own slots; the inbox and archived threads stay put', () => {
      const t = (id: string, order: number, archived = false) => ({ id, name: id, order, archived }) as ThreadT
      const out = reorderThreads([t('inbox', 1), t('a', 0), t('b', 2), t('old', 3, true), t('c', 4)], ['c', 'a', 'b'])
      expect(out.map((x) => [x.id, x.order])).toEqual([
        ['c', 0],
        ['inbox', 1],
        ['a', 2],
        ['old', 3],
        ['b', 4],
      ])
    })
    it('wireThreads sends null for cleared icon/color/topic only to a threads/2 Mac', () => {
      const t = { id: 'a', name: 'A', order: 0, archived: false, color: 'red' } as ThreadT
      expect(wireThreads([t], true, { base: [] })[0]).toMatchObject({ color: 'red', icon: null, topic: null })
      expect(wireThreads([t], false, { base: [] })[0]).not.toHaveProperty('icon')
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

  describe('grouping and order', () => {
    it('puts each parent before its sub-threads, and draws an orphan or a nested one at the top level', () => {
      const list = [t('trip', 1), t('notes', 2), t('packing', 3, 'trip'), t('visas', 4, 'trip'), t('lost', 5, 'gone')]
      expect(inDrawnOrder(list).map((x) => x.id)).toEqual(['trip', 'packing', 'visas', 'notes', 'lost'])
      // a hand edit two levels deep: the grandchild is not nested under a sub-thread
      const deep = [t('trip', 1), t('packing', 2, 'trip'), t('socks', 3, 'packing')]
      expect(groupSubThreads(deep).map((g) => [g.thread.id, g.subs.map((s) => s.id)])).toEqual([
        ['trip', ['packing']],
        ['socks', []],
      ])
    })
  })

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
      // a 44 x 44 px touch (web-ux audit 2026-11-10 #9), at the right of the row: sub-thread-chevron.spec.ts measures where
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
