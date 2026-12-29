// D36 (the thread row menu: long press, right-click, swipe, Mark all read) and the D14 leftover (Share on a message), plus
// the D38 row line, in jsdom against the in-memory client.
import type { MessageT, ThreadT } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  setPlatform(webPlatform)
  vi.unstubAllGlobals()
})

const T = (id: string, over: Partial<ThreadT> = {}): ThreadT =>
  ({
    id,
    name: id[0]?.toUpperCase() + id.slice(1),
    kind: 'fixed',
    order: 0,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T15:00:00.000Z',
    ...over,
  }) as ThreadT

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>
}
function mountList(client: TalosClient) {
  return render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/threads']}>
          <Where />
          <Routes>
            <Route path="/threads" element={<ThreadList />} />
            <Route path="*" element={null} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
}
function listClient(over: { online?: boolean; unread?: Record<string, number> } = {}) {
  const client = setup({})
  const threads = [
    T('inbox', { kind: 'system', order: 0 }),
    T('general', { order: 1 }),
    T('plans', { order: 2 }),
    T('ideas', { order: 3 }),
  ]
  client.store.setState((s) => ({
    ...s,
    threads,
    config: s.config ? { ...s.config, threads, default_thread: 'general' } : s.config,
    unread: over.unread ?? { plans: 2 },
    lastSeq: 77,
    presence: { ...s.presence, bridge_online: over.online ?? true },
  }))
  client.markThreadRead = vi.fn(() => true)
  client.markThreadUnread = vi.fn(() => true)
  client.patchConfig = vi.fn(async () => {})
  return client
}

describe('thread row menu', () => {
  it('a swipe left archives a plain thread, and on the default thread opens the menu with the reason instead', async () => {
    const client = listClient()
    mountList(client)
    const swipeLeft = (id: string) => {
      const el = screen.getByTestId(`thread-row-${id}`)
      fireEvent.pointerDown(el, { pointerType: 'touch', clientX: 260, clientY: 40 })
      fireEvent.pointerMove(el, { pointerType: 'touch', clientX: 200, clientY: 41 })
      fireEvent.pointerMove(el, { pointerType: 'touch', clientX: 120, clientY: 42 })
      fireEvent.pointerUp(el, { pointerType: 'touch', clientX: 120, clientY: 42 })
    }
    swipeLeft('general')
    expect((await screen.findByTestId('row-menu-note')).textContent).toMatch(/default/)
    expect(client.patchConfig).not.toHaveBeenCalled()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('row-menu')).toBeNull())
    swipeLeft('plans')
    await waitFor(() => expect(client.patchConfig).toHaveBeenCalledTimes(1))
  })
})

const msg = (over: Partial<MessageT> = {}): MessageT =>
  ({
    id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: 'The venue is booked for Saturday.',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2026-10-28T15:00:00.000Z',
    ...over,
  }) as MessageT
function mountMsg(m: MessageT, client: TalosClient = setup({})) {
  return render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MetaProvider store={createMetaStore()}>
          <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
        </MetaProvider>
      </ClientProvider>
    </StorageProvider>,
  )
}

describe('review findings', () => {
  it('Unmute gives a needs_you thread back needs_you, not all', async () => {
    const client = listClient()
    const plans = T('plans', { order: 2, notify: 'needs_you' })
    client.store.setState((s) => ({ ...s, threads: s.threads.map((t) => (t.id === 'plans' ? plans : t)) }))
    mountList(client)
    fireEvent.contextMenu(screen.getByTestId('thread-row-plans'))
    fireEvent.click(await screen.findByTestId('row-mute'))
    await waitFor(() => expect(client.patchConfig).toHaveBeenCalledTimes(1))
    const first = (client.patchConfig as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      threads: Array<{ id: string; notify: string }>
    }
    expect(first.threads.find((t) => t.id === 'plans')?.notify).toBe('off')
    // the Mac applied it
    client.store.setState((s) => ({
      ...s,
      threads: s.threads.map((t) => (t.id === 'plans' ? { ...t, notify: 'off' as const } : t)),
    }))
    await waitFor(() => expect(screen.queryByTestId('row-menu')).toBeNull())
    fireEvent.contextMenu(screen.getByTestId('thread-row-plans'))
    const mute = await screen.findByTestId('row-mute')
    expect(mute.textContent).toBe('Unmute')
    fireEvent.click(mute)
    await waitFor(() => expect(client.patchConfig).toHaveBeenCalledTimes(2))
    const second = (client.patchConfig as ReturnType<typeof vi.fn>).mock.calls[1]?.[0] as {
      threads: Array<{ id: string; notify: string }>
    }
    expect(second.threads.find((t) => t.id === 'plans')?.notify).toBe('needs_you')
  })
})

describe('D38 Edit on a lost message with a file', () => {
  /** Taps Edit on a lost message with these files, where the relay answers a HEAD for each file with its status. */
  const editLost = async (status: Record<string, number>, taps = 1) => {
    const asked: string[] = []
    useComposerStore.setState({ chips: {} })
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      const id = /\/media\/(\w+)/.exec(String(url))?.[1] ?? ''
      asked.push(`${init?.method} ${id}`)
      const code = status[id]
      if (!code) throw new TypeError('no network')
      return new Response(null, { status: code })
    })
    try {
      const client = setup({}) as unknown as TalosClient & { discardMessage: ReturnType<typeof vi.fn> }
      client.discardMessage = vi.fn(async () => {})
      const files = Object.keys(status).map((media_id) => ({ media_id, name: media_id, mime: 'image/jpeg', size: 10 }))
      mountMsg(
        msg({ author: 'owner', text: 'see this', receipt: 'not_delivered', attachments: files as never }),
        client,
      )
      for (let i = 0; i < taps; i++) fireEvent.click(screen.getByTestId('send-failed-edit'))
      await waitFor(() => expect(useComposerStore.getState().chips.general?.length).toBe(files.length))
      return { asked, client, chips: useComposerStore.getState().chips.general ?? [] }
    } finally {
      vi.unstubAllGlobals()
    }
  }

  it('each file goes by its own answer, and only one the relay says it holds is ready', async () => {
    const { chips } = await editLost({ md_here: 200, md_dropped: 410, md_unknown: 404, md_error: 500, md_offline: 0 })
    expect(chips.map((c) => [c.name, c.state, c.ref !== undefined])).toEqual([
      ['md_here', 'ready', true],
      ['md_dropped', 'error', false],
      ['md_unknown', 'error', false],
      ['md_error', 'error', false],
      ['md_offline', 'error', false],
    ])
    expect(chips.map((c) => c.note?.startsWith('No longer stored'))).toEqual([undefined, true, true, false, false])
  })

  it('a second tap while the relay is asked does not add the message twice', async () => {
    const { client, chips } = await editLost({ md_here: 200 }, 2)

    expect(chips).toHaveLength(1)
    expect(client.discardMessage).toHaveBeenCalledTimes(1)
    expect(useComposerStore.getState().chips.general).toHaveLength(1)
  })
})
