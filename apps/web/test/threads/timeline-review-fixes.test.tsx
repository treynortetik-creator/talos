// Review of the new-device Timeline PR: the Inbox keeps its history, the line and the mark-read guard hold up on a cold
// launch, a long thread retries, and a wiped window starts the open over.
import type { MessageT } from '@talos-app/protocol'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn() // jsdom has none
})

const msg = (seq: number, thread = 'general', over: Partial<MessageT> = {}): MessageT => ({
  id: `m_${thread}_${String(seq).padStart(4, '0')}`,
  thread_id: thread,
  author: 'agent',
  kind: 'text',
  text: `message ${seq}`,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq,
  created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) + seq * 60_000).toISOString(),
  ...over,
})
const range = (from: number, to: number, thread = 'general') =>
  Array.from({ length: to - from + 1 }, (_, i) => msg(from + i, thread))

const inboxThread = {
  id: 'inbox',
  name: 'Inbox',
  kind: 'system',
  order: 0,
  notify: 'all',
  archived: false,
  created_at: '2026-10-01T00:00:00.000Z',
} as never

function make(
  opts: { thread?: string; rows?: MessageT[]; unread?: number; readUpto?: number; offline?: boolean } = {},
) {
  const thread = opts.thread ?? 'general'
  const client: FakeClient = setup(opts.offline ? { macOffline: true } : {})
  client.store.setState((s) => ({
    ...s,
    threads: thread === 'inbox' && !s.threads.some((t) => t.id === 'inbox') ? [...s.threads, inboxThread] : s.threads,
    messages: { ...s.messages, [thread]: opts.rows ?? [] },
    unread: { [thread]: opts.unread ?? 0 },
    ...(opts.readUpto !== undefined ? { readUpto: { [thread]: opts.readUpto } } : {}),
  }))
  const load = vi.fn(
    async (_t: string, _before?: number): Promise<{ hasMore: boolean; unavailable?: 'mac_offline'; stale?: true }> => ({
      hasMore: false,
    }),
  )
  client.loadHistory = load
  return { client, load, thread }
}
const open = (client: FakeClient, thread = 'general') =>
  renderWith(<ThreadScreen />, client, `/t/${thread}`, '/t/:thread')
const put = (client: FakeClient, thread: string, rows: MessageT[]) =>
  act(() => client.store.setState((s) => ({ ...s, messages: { ...s.messages, [thread]: rows } })))

describe('mark read', () => {
  it('a tab switch does not clear unread while nothing is on screen and the Mac may hold more', async () => {
    const { client, load } = make({ unread: 30, offline: true })
    load.mockResolvedValue({ hasMore: false, unavailable: 'mac_offline' })
    open(client)
    await screen.findByText(/live on your Mac/)
    fireEvent(document, new Event('visibilitychange'))
    expect(client.store.getState().unread.general).toBe(30)
  })
})

describe('the "New messages" line', () => {
  it('stays on the first unread message as live replies land', async () => {
    const { client } = make({ rows: range(51, 60), unread: 3, readUpto: 57 })
    open(client)
    const marker = await screen.findByTestId('unread-marker')
    expect(marker.nextElementSibling?.textContent).toContain('message 58')
    put(client, 'general', range(51, 63))
    const after = screen.getByTestId('unread-marker')
    expect(after.nextElementSibling?.textContent).toContain('message 58')
  })

  it('unread above the loaded rows: pages back until the line can be placed, and does not mark them read first', async () => {
    const { client, load } = make({ rows: range(11, 60), unread: 60, readUpto: 0 })
    load.mockImplementation(async () => {
      client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: range(1, 60) } }))
      return { hasMore: false }
    })
    open(client)
    expect(client.store.getState().unread.general).toBe(60) // nothing marked before the page lands
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
    const marker = await screen.findByTestId('unread-marker')
    expect(marker.nextElementSibling?.textContent).toContain('message 1')
  })
})

describe('loading history', () => {
  it('a long thread retries when the Mac returns after an offline answer', async () => {
    const { client, load } = make({ rows: range(1, 60) })
    load.mockResolvedValueOnce({ hasMore: true, unavailable: 'mac_offline' })
    load.mockResolvedValue({ hasMore: false })
    open(client)
    await userEvent.click(await screen.findByTestId('load-earlier'))
    expect(await screen.findByText(/live on your Mac/)).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(1)
    act(() => client.store.setState((s) => ({ ...s, readySeq: (s.readySeq ?? 0) + 1 })))
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText(/live on your Mac/)).toBeNull())
  })
})

describe('a window wiped under an open thread', () => {
  it('asks again instead of saying "No messages yet", and holds the unread', async () => {
    const { client, load } = make({ rows: range(1, 5), unread: 0 })
    load.mockResolvedValueOnce({ hasMore: false })
    load.mockResolvedValue({ hasMore: false, unavailable: 'mac_offline' }) // the Mac has not answered yet
    open(client)
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
    await screen.findByText('message 5')
    act(() =>
      client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [] }, unread: { general: 3 } })),
    )
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    expect(screen.queryByText(/No messages yet/)).toBeNull()
    expect(client.store.getState().unread.general).toBe(3)
  })
})
