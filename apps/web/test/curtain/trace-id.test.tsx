// @vitest-environment jsdom
// Which trace a thread's "Behind the curtain" reads (features/curtain/entry.tsx useTraceId): General's Main, or a dedicated SDK thread's own.
import { MAIN_TRACE_FEATURE, THREAD_TRACE_PAGE_FEATURE } from '@talos-app/protocol'
import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useTraceId } from '../../src/features/curtain/entry.tsx'
import { SessionSheet } from '../../src/features/session/SessionSheet.tsx'
import { ThreadView } from '../../src/features/threads/ThreadScreen.tsx'
import { ThreadSettings } from '../../src/features/threads/ThreadSettings.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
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

type Opts = { feature?: boolean; listed?: boolean }
function setup({ feature = true, listed = true }: Opts = {}): FakeClient {
  const client = createFakeClient()
  client.store.setState((s) => ({
    presence: {
      ...s.presence,
      features: [
        ...(s.presence.features ?? []).filter((f) => f !== THREAD_TRACE_PAGE_FEATURE),
        ...(listed ? [THREAD_TRACE_PAGE_FEATURE] : []),
        ...(feature ? [MAIN_TRACE_FEATURE] : []),
      ],
    },
    relayFeatures: [
      ...s.relayFeatures.filter((f) => f !== THREAD_TRACE_PAGE_FEATURE),
      ...(listed ? [THREAD_TRACE_PAGE_FEATURE] : []),
    ],
  }))
  return client
}
const mainId = (c: FakeClient) => c.store.getState().config?.default_thread as string
// a second ordinary thread beside General (the fake Mac has only General and the inbox)
const otherId = (c: FakeClient) => {
  const general = c.store.getState().threads.find((t) => t.id === mainId(c))
  if (!general) throw new Error('no default thread')
  c.store.setState((s) => ({ threads: [...s.threads, { ...general, id: 'side', name: 'Side' }] }))
  return 'side'
}
const patchThread = (c: FakeClient, id: string, patch: Record<string, unknown>) =>
  c.store.setState((s) => ({ threads: s.threads.map((t) => (t.id === id ? { ...t, ...patch } : t)) }))
const wrap =
  (client: FakeClient) =>
  ({ children }: { children: ReactNode }) => <ClientProvider client={client}>{children}</ClientProvider>
const idOf = (c: FakeClient, id: string) => renderHook(() => useTraceId(id), { wrapper: wrap(c) }).result.current

describe('useTraceId', () => {
  it('General, feature on, curtain paged: main', () => {
    const c = setup()
    expect(idOf(c, mainId(c))).toBe('main')
  })
  it('feature off: none', () => {
    const c = setup({ feature: false })
    expect(idOf(c, mainId(c))).toBeUndefined()
  })
  it('curtain not paged: none', () => {
    const c = setup({ listed: false })
    expect(idOf(c, mainId(c))).toBeUndefined()
  })
  it('a dedicated SDK thread: its own id', () => {
    const c = setup()
    const id = otherId(c)
    patchThread(c, id, { session: 'dedicated', runtime: 'sdk' })
    expect(idOf(c, id)).toBe(id)
  })
  it('another shared thread: none', () => {
    const c = setup()
    expect(idOf(c, otherId(c))).toBeUndefined()
  })
  it('an archived General: none, even with the feature on', () => {
    const c = setup()
    patchThread(c, mainId(c), { archived: true })
    expect(idOf(c, mainId(c))).toBeUndefined()
  })
  it('an archived thread: none', () => {
    const c = setup()
    const id = otherId(c)
    patchThread(c, id, { session: 'dedicated', runtime: 'sdk', archived: true })
    expect(idOf(c, id)).toBeUndefined()
  })
})

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))))
const shell = (c: FakeClient, node: ReactNode) =>
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={c}>
        <MemoryRouter>{node}</MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
const threadOf = (c: FakeClient, id: string) => {
  const t = c.store.getState().threads.find((x) => x.id === id)
  if (!t) throw new Error('no thread')
  return t
}
const openMenu = async () => {
  await act(async () => screen.getByTestId('thread-settings-trigger').click())
}

describe('Behind the curtain in the thread menu', () => {
  it('General, feature on: the item opens the sheet and asks for trace main', async () => {
    const c = setup()
    const page = vi.spyOn(c.trace, 'page')
    shell(c, <ThreadSettings thread={threadOf(c, mainId(c))} />)
    await openMenu()
    await act(async () => screen.getByTestId('thread-menu-curtain').click())
    await settle()
    expect(page).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'main' }))
    expect(page).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: mainId(c) }))
  })
  it("General: the sheet says it is Main's trace and shows the bridge's redacted text as it came", async () => {
    const c = setup()
    vi.spyOn(c.trace, 'page').mockResolvedValue({
      items: [{ seq: 1, at: '2026-01-02T03:04:05.000Z', kind: 'assistant_message', text: 'token [redacted] in use' }],
      nextSeq: 1,
      hasMore: false,
      prevSeq: 1,
      hasOlder: false,
      live: [],
    })
    shell(c, <ThreadSettings thread={threadOf(c, mainId(c))} />)
    await openMenu()
    await act(async () => screen.getByTestId('thread-menu-curtain').click())
    await settle()
    expect(screen.getByText('What Main did, step by step, in every thread it answers.')).toBeTruthy()
    expect(screen.getByTestId('curtain-list').textContent).toContain('token [redacted] in use')
  })
  it('feature off (Main on tmux): no item', async () => {
    const c = setup({ feature: false })
    shell(c, <ThreadSettings thread={threadOf(c, mainId(c))} />)
    await openMenu()
    expect(screen.queryByTestId('thread-menu-curtain')).toBeNull()
  })
  it('a dedicated SDK thread: the item asks for its own id', async () => {
    const c = setup()
    const id = otherId(c)
    patchThread(c, id, { session: 'dedicated', runtime: 'sdk' })
    const page = vi.spyOn(c.trace, 'page')
    shell(c, <ThreadSettings thread={threadOf(c, id)} />)
    await openMenu()
    await act(async () => screen.getByTestId('thread-menu-curtain').click())
    await settle()
    expect(page).toHaveBeenCalledWith(expect.objectContaining({ threadId: id }))
    expect(page).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: 'main' }))
  })
})

describe('Behind the curtain in the agent drawer', () => {
  it('General: the entry asks for trace main', async () => {
    const c = setup()
    const page = vi.spyOn(c.trace, 'page')
    shell(c, <SessionSheet open onOpenChange={() => {}} threadId={mainId(c)} />)
    await act(async () => screen.getByTestId('session-curtain').click())
    await settle()
    expect(page).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'main' }))
  })
})

describe('the switch', () => {
  it('General never shows it, even with the feature on', async () => {
    const c = setup()
    shell(c, <ThreadView threadId={mainId(c)} />)
    await settle()
    expect(screen.queryByTestId('thread-view-switch')).toBeNull()
  })
})
