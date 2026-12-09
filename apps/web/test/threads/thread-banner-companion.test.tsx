// ThreadBanner reads the companion flag: while the Mac companion delivers replies, a reply in another thread is HELD (not
// toasted); when he stops, the page toasts what he did not show. This fails if ThreadBanner stops reading the flag or
// stops reporting the thread on screen (a card page counts as its thread).
import { newId } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadBanner } from '../../src/features/threads/ThreadBanner.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import {
  heldReplies,
  resetCompanionRepliesForTest,
  setCompanionReplies,
  viewingThread,
} from '../../src/lib/native/companionReplies.ts'
import { ToastProvider, ToastViewport } from '../../src/ui/toast.tsx'
import { makeCard, setup } from '../cards/helpers.tsx'

for (const k of ['hasPointerCapture', 'setPointerCapture', 'releasePointerCapture'] as const)
  (Element.prototype as unknown as Record<string, unknown>)[k] ??= () => false

beforeEach(() => resetCompanionRepliesForTest())
afterEach(() => {
  cleanup()
  resetCompanionRepliesForTest()
})

let n = 0
const reply = (thread_id: string, text: string) => ({
  id: `m_cb_${++n}`,
  thread_id,
  author: 'agent' as const,
  kind: 'text' as const,
  text,
  format: 'plain' as const,
  attachments: [],
  via: 'app' as const,
  created_at: new Date().toISOString(),
})

function addThread(client: FakeClient, id: string, name: string) {
  client.store.setState((s) => ({
    ...s,
    threads: [
      ...s.threads,
      {
        id,
        name,
        kind: 'fixed' as const,
        order: 5,
        notify: 'all' as const,
        archived: false,
        created_at: '2026-10-01T00:00:00.000Z',
      },
    ],
  }))
}

function shell(client: FakeClient, route: string) {
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={[route]}>
        <ToastProvider swipeDirection="up">
          <Routes>
            <Route path="*" element={<ThreadBanner />} />
          </Routes>
          <ToastViewport />
        </ToastProvider>
      </MemoryRouter>
    </ClientProvider>,
  )
}

const land = (client: FakeClient, thread: string, text: string) =>
  act(() => {
    const m = reply(thread, text)
    client.store.setState((s) => ({
      ...s,
      messages: { ...s.messages, [thread]: [...(s.messages[thread] ?? []), m] },
      unread: { ...s.unread, [thread]: (s.unread[thread] ?? 0) + 1 },
    }))
  })

function landBurst(client: FakeClient) {
  const now = Date.now()
  const newer = { ...reply('alpha', 'Newer reply'), created_at: new Date(now - 1_000).toISOString() }
  const older = { ...reply('beta', 'Older reply'), created_at: new Date(now - 10_000).toISOString() }
  const onScreen = { ...reply('general', 'Live thread reply'), created_at: new Date(now).toISOString() }
  act(() =>
    client.store.setState((s) => ({
      messages: { ...s.messages, alpha: [newer], beta: [older], general: [onScreen] },
      unread: { ...s.unread, alpha: 1, beta: 1, general: 1 },
    })),
  )
}

describe('ThreadBanner and the Mac companion', () => {
  it('keeps a manual unread mark from announcing a cached reply, even after its row is updated', () => {
    const client = setup()
    addThread(client, 'research', 'Research')
    const cached = reply('research', 'Already read')
    client.store.setState((s) => ({ messages: { ...s.messages, research: [cached] } }))
    shell(client, '/t/general')
    act(() => {
      client.store.setState((s) => ({ messages: { ...s.messages, research: [{ ...cached, text: 'Updated' }] } }))
      client.markThreadUnread('research')
    })
    expect(client.store.getState().unread.research).toBe(1)
    expect(screen.queryByTestId('thread-banner')).toBeNull()
    land(client, 'research', 'A live reply')
    expect(screen.getByTestId('thread-banner').textContent).toContain('A live reply')
  })

  it('keeps a manual unread mark quiet when a silent reply landed in the same turn', () => {
    const client = setup()
    addThread(client, 'research', 'Research')
    shell(client, '/t/general')
    act(() => {
      client.store.setState((s) => ({
        messages: { ...s.messages, research: [reply('research', 'Silent reply')] },
      }))
      client.markThreadUnread('research')
    })
    expect(client.store.getState().unread.research).toBe(1)
    expect(screen.queryByTestId('thread-banner')).toBeNull()
    land(client, 'research', 'A live reply')
    expect(screen.getByTestId('thread-banner').textContent).toContain('A live reply')
  })

  it('shows no toast while he delivers, and holds the reply for him', () => {
    const client = setup()
    addThread(client, 'research', 'Research')
    shell(client, '/t/general')
    act(() => setCompanionReplies(true))
    land(client, 'research', 'Found three venues')
    expect(screen.queryByTestId('thread-banner')).toBeNull()
    expect(heldReplies().map((h) => h.thread_id)).toEqual(['research'])
  })

  it('shows the toast as today when no shell ever sent the flag', async () => {
    const client = setup()
    addThread(client, 'research', 'Research')
    shell(client, '/t/general')
    land(client, 'research', 'Found three venues')
    expect((await screen.findByTestId('thread-banner')).textContent).toMatch(/Found three venues/)
  })

  it('shows a reply in the same thread while its history is open', () => {
    const client = setup()
    shell(client, `/t/general?m=${newId('m')}`)
    land(client, 'general', 'A reply arrived during history')
    expect(screen.getByTestId('thread-banner').textContent).toContain('A reply arrived during history')
  })

  it('keeps a reply quiet while the live thread is open', () => {
    const client = setup()
    shell(client, '/t/general')
    land(client, 'general', 'A reply arrived in the live thread')
    expect(screen.queryByTestId('thread-banner')).toBeNull()
  })

  it('treats an invalid history anchor as the live thread', () => {
    const client = setup()
    shell(client, '/t/general?m=invalid')
    act(() => setCompanionReplies(true))
    land(client, 'general', 'A reply in the live thread')
    expect(viewingThread()).toBe('general')
    expect(heldReplies()).toEqual([])
    expect(screen.queryByTestId('thread-banner')).toBeNull()
  })

  it('shows the newest eligible reply when multiple threads gain unread together', () => {
    const client = setup()
    addThread(client, 'alpha', 'Alpha')
    addThread(client, 'beta', 'Beta')
    shell(client, '/t/general')
    landBurst(client)
    expect(screen.getByTestId('thread-banner').textContent).toContain('Newer reply')
  })

  it('toasts the newest reply if the companion cannot save its sequence after holding the older reply', () => {
    const client = setup()
    addThread(client, 'alpha', 'Alpha')
    addThread(client, 'beta', 'Beta')
    shell(client, '/t/general')
    act(() => setCompanionReplies(true))
    const write = Storage.prototype.setItem
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementationOnce(write)
      .mockImplementationOnce(() => {
        throw new Error('Storage is full')
      })
    try {
      landBurst(client)
      expect(screen.getByTestId('thread-banner').textContent).toContain('Newer reply')
      expect(heldReplies().map((held) => held.thread_id)).toEqual(['beta'])
    } finally {
      setItem.mockRestore()
    }
  })

  it('lets the companion deliver replies in the thread whose history is open', async () => {
    const client = setup()
    shell(client, `/t/general?m=${newId('m')}`)
    act(() => setCompanionReplies(true))
    land(client, 'general', 'A reply for the companion')
    expect(screen.queryByTestId('thread-banner')).toBeNull()
    expect(heldReplies().map((h) => h.thread_id)).toEqual(['general'])
    expect(viewingThread()).toBeNull()
    act(() => setCompanionReplies(false))
    expect((await screen.findByTestId('thread-banner')).textContent).toContain('A reply for the companion')
  })

  it('toasts the held reply when he stops delivering', async () => {
    const client = setup()
    addThread(client, 'research', 'Research')
    shell(client, '/t/general')
    act(() => setCompanionReplies(true))
    land(client, 'research', 'Found three venues')
    expect(screen.queryByTestId('thread-banner')).toBeNull()
    act(() => setCompanionReplies(false))
    expect((await screen.findByTestId('thread-banner')).textContent).toMatch(/Found three venues/)
  })

  it('reports the thread on screen, and a card page counts as its thread', () => {
    const client = setup()
    shell(client, '/t/general')
    expect(viewingThread()).toBe('general')
    cleanup()
    const card = makeCard({ thread_id: 'general' })
    act(() => client.store.setState((s) => ({ ...s, cards: [card] })))
    shell(client, `/card/${card.id}`)
    expect(viewingThread()).toBe('general')
    cleanup()
    shell(client, '/')
    expect(viewingThread()).toBeNull()
  })

  it('holds nothing for the thread of the card on screen', () => {
    const client = setup()
    const card = makeCard({ thread_id: 'general' })
    act(() => client.store.setState((s) => ({ ...s, cards: [card] })))
    shell(client, `/card/${card.id}`)
    act(() => setCompanionReplies(true))
    land(client, 'general', 'on the card thread')
    expect(heldReplies()).toEqual([])
  })
})
