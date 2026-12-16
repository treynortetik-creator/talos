// #1768: history rows with no seq sit where their page put them, so ↓ (Jump to latest) and a thread switch end on the
// newest message. jsdom has no layout: scroll heights are set by hand; a real engine's paint is not proven here.
import type { MessageT } from '@talos-app/protocol'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { expect, it, vi } from 'vitest'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { placePage } from '../../src/lib/historyPlace.ts'
import { setup } from '../cards/helpers.tsx'

const msg = (id: string, seq?: number, author: MessageT['author'] = 'agent'): MessageT => ({
  id,
  thread_id: 'a',
  author,
  kind: 'text',
  text: id,
  format: 'plain',
  attachments: [],
  via: 'app',
  ...(seq !== undefined ? { seq } : {}),
  created_at: new Date(Date.UTC(2026, 11, 11) + (seq ?? 0) * 60_000).toISOString(),
})

it('↓ and a return to the thread end on the newest message after older history loaded', async () => {
  const client = setup({})
  client.loadHistory = vi.fn(async () => ({ hasMore: false }))
  const newer = Array.from({ length: 60 }, (_, i) => msg(`m_newer_${i}`, 100 + i))
  const older = placePage([msg('m_first', undefined, 'owner'), msg('m_reply', 50), msg('m_owner', undefined, 'owner')])
  client.store.setState((s) => ({
    ...s,
    // the old page is after the newer rows in the list, as rows fetched later can be
    messages: { ...s.messages, a: [...newer, ...older], b: [] },
    readySeq: 1,
    connection: 'online',
  }))
  const scrollRef = { current: null as HTMLDivElement | null }
  const ui = (thread: string) => (
    <ClientProvider client={client}>
      <MemoryRouter>
        <Timeline threadId={thread} scrollRef={scrollRef} onOpenItem={vi.fn()} />
      </MemoryRouter>
    </ClientProvider>
  )
  const view = render(ui('a'))
  const el = screen.getByTestId('timeline')
  Object.defineProperties(el, { clientHeight: { value: 400 }, scrollHeight: { value: 5000 } })
  const last = () => Array.from(el.querySelectorAll<HTMLElement>('[data-msg-id]')).at(-1)?.dataset.msgId
  el.scrollTop = 0
  fireEvent.scroll(el)
  await act(async () => fireEvent.click(screen.getByTestId('jump-to-latest')))
  expect(el.scrollTop).toBe(5000)
  expect(last()).toBe('m_newer_59')
  await act(async () => view.rerender(ui('b')))
  await act(async () => view.rerender(ui('a')))
  expect(last()).toBe('m_newer_59')
})
