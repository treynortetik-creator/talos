// @vitest-environment jsdom
// The "Chat / Raw feed" switch of an SDK thread (features/curtain/ThreadViewSwitch.tsx): only an SDK thread on a bridge and relay that page
// the trace has it, and it swaps the thread's message list for the raw feed, kept per thread.
import { THREAD_TRACE_PAGE_FEATURE } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getCurtainView } from '../../src/features/curtain/viewMode.ts'
import { ThreadView } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function mount(sdk: boolean, id = 'general', highlightCard?: string) {
  const client = createFakeClient()
  client.store.setState((s) => ({
    threads: s.threads.map((t) =>
      t.id === id ? { ...t, session: 'dedicated', ...(sdk ? { runtime: 'sdk' as const } : {}) } : t,
    ),
    presence: { ...s.presence, features: [...(s.presence.features ?? []), THREAD_TRACE_PAGE_FEATURE] },
    relayFeatures: [...s.relayFeatures, THREAD_TRACE_PAGE_FEATURE],
  }))
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>
          <ThreadView threadId={id} {...(highlightCard ? { highlightCard } : {})} />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return client
}
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))))

describe('the thread view switch', () => {
  it('is not there on a thread that is not on the SDK', async () => {
    mount(false)
    await settle()
    expect(screen.queryByTestId('thread-view-switch')).toBeNull()
  })

  it('on an SDK thread: Chat by default, Raw feed swaps the message list for raw events, Chat swaps back', async () => {
    mount(true)
    await settle()
    expect(screen.getByTestId('thread-view-chat').getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByTestId('raw-thread')).toBeNull()
    await act(async () => screen.getByTestId('thread-view-raw').click())
    await settle()
    expect(screen.getByTestId('raw-thread')).toBeTruthy()
    expect(screen.getAllByTestId('raw-row').length).toBeGreaterThan(0)
    await act(async () => screen.getByTestId('thread-view-chat').click())
    await settle()
    expect(screen.queryByTestId('raw-thread')).toBeNull()
  })

  it('the choice is remembered for that thread only', async () => {
    mount(true)
    await settle()
    await act(async () => screen.getByTestId('thread-view-raw').click())
    cleanup()
    mount(true)
    await settle()
    expect(screen.getByTestId('raw-thread')).toBeTruthy()
    cleanup()
    const other = createFakeClient()
      .store.getState()
      .threads.find((t) => t.id !== 'general')?.id
    expect(other).toBeTruthy()
    mount(true, other as string)
    await settle()
    expect(screen.queryByTestId('raw-thread')).toBeNull()
  })

  it('a card link (an approval push) shows the chat even when the thread was left on Raw feed, and puts the choice back to Chat', async () => {
    mount(true)
    await settle()
    await act(async () => screen.getByTestId('thread-view-raw').click())
    expect(screen.getByTestId('raw-thread')).toBeTruthy()
    cleanup()
    mount(true, 'general', 'c_00000000000000000000000001')
    await settle()
    expect(screen.queryByTestId('raw-thread')).toBeNull()
    expect(screen.getByTestId('thread-view-chat').getAttribute('aria-pressed')).toBe('true')
    expect(getCurtainView('general')).toBe('chat')
  })

  it('the switch sits in the wrapper that hides with the keyboard', async () => {
    mount(true)
    await settle()
    expect(screen.getByTestId('thread-view-switch').parentElement?.className).toContain('kb-hide-banner')
  })
})
