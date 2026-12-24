// @vitest-environment jsdom
// Issue 2264: one message stamped by a clock that ran ahead must not pull the messages after it under its day.
import type { MessageT } from '@talos-app/protocol'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { orderTimelineRows } from '../../src/features/threads/timelineRows.ts'
import { useTimelineRows } from '../../src/features/threads/useTimelineRows.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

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
    const list = [msg('a', at(10, 9), 1), msg('ahead', at(12, 9), 2), msg('b', at(10, 10), 3), msg('c', at(10, 11), 4)]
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
