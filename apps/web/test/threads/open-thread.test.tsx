import { type MessageT, newId } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BrowserRouter, MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadBanner } from '../../src/features/threads/ThreadBanner.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { OFFLINE_WAIT_MS } from '../../src/features/threads/useMissingThread.ts'
import { ClientProvider, type ClientState } from '../../src/lib/client.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { ToastProvider, ToastViewport } from '../../src/ui/toast.tsx'
import { LocationProbe, setup } from '../cards/helpers.tsx'
import { scriptedSockets } from '../helpers/scripted-socket.ts'

describe('banner history', () => {
  let client: SocketClient | undefined

  afterEach(() => {
    cleanup()
    client?.close()
    window.history.replaceState(null, '', '/')
  })

  const reply = (text: string): MessageT => ({
    id: newId('m'),
    author: 'agent',
    thread_id: 'general',
    kind: 'text',
    text,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date().toISOString(),
  })

  const liveReply = (seq: number, text: string) => ({
    ...mkFrame('reply', { message: reply(text) }),
    relay: { seq, received_at: new Date().toISOString() },
  })

  it('keeps replies unread in history and opens the live timeline from the banner', async () => {
    const rig = scriptedSockets({
      server_seq: 0,
      threads: [
        {
          id: 'general',
          name: 'General',
          kind: 'fixed',
          order: 0,
          notify: 'all',
          archived: false,
          created_at: new Date().toISOString(),
        },
      ],
    })
    const socket = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: rig.Impl,
      isOnline: () => true,
    })
    client = socket
    await socket.ensureDevice()
    await socket.start({ pinned: true })
    await waitFor(() => expect(socket.store.getState().connection).toBe('online'))
    rig.push(liveReply(1, 'Already unread'))
    await waitFor(() => expect(socket.store.getState().unread.general).toBe(1))

    const anchor = reply('Older conversation')
    window.history.replaceState(null, '', `/t/general?m=${anchor.id}`)
    render(
      <ClientProvider client={socket}>
        <BrowserRouter>
          <ToastProvider>
            <ThreadBanner />
            <ToastViewport />
            <Routes>
              <Route path="t/:thread" element={<ThreadScreen />} />
            </Routes>
          </ToastProvider>
        </BrowserRouter>
      </ClientProvider>,
    )

    await waitFor(() => expect(rig.sent('history.request')).toHaveLength(1))
    const request = rig.sent('history.request')[0]
    act(() =>
      rig.push(
        mkFrame('history.page', {
          request_id: request?.request_id,
          thread_id: 'general',
          messages: [anchor],
          has_more: false,
          has_newer: true,
        }),
      ),
    )
    await screen.findByText('Older conversation')
    expect(socket.store.getState().unread.general).toBe(1)
    expect(rig.sent('thread.read')).toEqual([])

    act(() => rig.push(liveReply(2, 'New while in history')))
    await waitFor(() => expect(socket.store.getState().unread.general).toBe(2))
    expect((await screen.findByTestId('thread-banner')).textContent).toContain('New while in history')
    fireEvent.click(screen.getByTestId('thread-banner-open'))
    await screen.findByTestId('thread-screen')
    expect(window.location.pathname + window.location.search).toBe('/t/general')
    await waitFor(() => expect(socket.store.getState().unread.general).toBe(0))
    await waitFor(() => expect(rig.sent('thread.read').at(-1)?.up_to_seq).toBe(2))

    act(() => rig.push(liveReply(3, 'New while live')))
    await screen.findByText('New while live')
    await waitFor(() => expect(socket.store.getState().unread.general).toBe(0))
    expect(screen.queryByTestId('thread-banner')).toBeNull()
  })
})

// `/t/:thread` for a thread that is not in the list: it waits while the relay may still name it, and leads to the thread list
// only once the relay has answered without it. With no connection it says so, and never decides.
describe('missing thread', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  function open(first: Partial<ClientState>, id = 'trip') {
    const client = setup()
    const put = (s: Partial<ClientState>) => act(() => client.store.setState(s))
    put(first)
    const known = client.store.getState().threads
    const trip = { ...known.find((t) => t.id === 'general')!, id: 'trip', name: 'Trip' }
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={[`/t/${id}`]}>
            <Routes>
              <Route path="/t/:thread" element={<ThreadScreen />} />
              <Route path="/threads" element={<div data-testid="list" />} />
            </Routes>
            <LocationProbe />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms))
    return { put, wait, known, trip, atList: () => screen.queryByTestId('list') !== null }
  }

  const cutOff = () => screen.queryByText(/Talos is not connected/) !== null
  const linkToList = () => screen.getByRole('link', { name: 'Threads' }).getAttribute('href')

  it('offline: says so after a moment, with a way to the list, and still opens the thread a late `ready` brings', () => {
    const t = open({ connection: 'offline' })
    t.wait(OFFLINE_WAIT_MS - 500)
    expect(cutOff()).toBe(false)
    t.put({ connection: 'connecting' })
    t.wait(OFFLINE_WAIT_MS)
    expect(cutOff()).toBe(false)
    t.put({ connection: 'offline' })
    t.wait(OFFLINE_WAIT_MS)
    expect(cutOff()).toBe(true)
    expect(linkToList()).toBe('/threads')
    t.wait(3_600_000)
    expect(t.atList()).toBe(false)
    t.put({ connection: 'online', readySeq: 1, threads: [...t.known, t.trip] })
    expect(screen.getByTestId('thread-screen')).toBeTruthy()
  })
})
