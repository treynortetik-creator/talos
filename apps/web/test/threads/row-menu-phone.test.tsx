// The press-and-hold menu on a thread row can start a side chat, which on a phone had no button at all, and it keeps 12 px
// from the screen's edge. The side chat sheet, from here or from the header's menu, outlives whatever changes behind it.
import type { ThreadT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

const ITEM = 'Start a side chat'

beforeEach(() => {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('max-width'),
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
})
afterEach(() => {
  cleanup()
  usePhonePanel.setState({ open: null })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const T = (id: string, order: number, over: Partial<ThreadT> = {}) =>
  ({
    id,
    name: id[0]?.toUpperCase() + id.slice(1),
    kind: 'fixed',
    order,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T15:00:00.000Z',
    ...over,
  }) as ThreadT

function seed(over: { sessions?: boolean; subthreads?: boolean } = {}): FakeClient {
  const client = setup()
  const threads = [
    T('inbox', 0, { kind: 'system' }),
    T('general', 1),
    T('trip', 2),
    T('notes', 3),
    T('packing', 4, { parent_id: 'notes' }),
  ]
  client.store.setState((s) => ({
    ...s,
    threads,
    config: s.config
      ? { ...s.config, threads, default_thread: 'general', dedicated: { enabled: over.sessions ?? true } as never }
      : s.config,
    presence: {
      ...s.presence,
      features: [
        ...(s.presence.features ?? []).filter((f) => f !== 'subthreads/1'),
        ...(over.subthreads === false ? [] : ['subthreads/1']),
      ],
    },
  }))
  return client
}

const list = (client: FakeClient) => renderWith(<ThreadList />, client, '/threads', '/threads')
const hold = async (el: HTMLElement) => {
  fireEvent.contextMenu(el)
  return await screen.findByTestId('row-menu')
}

describe('a side chat from the thread row menu', () => {
  it('opens the side chat sheet for that thread from the Threads list', async () => {
    list(seed())
    const menu = await hold(screen.getByTestId('thread-row-trip'))
    await userEvent.click(within(menu).getByRole('button', { name: ITEM }))
    const sheet = await screen.findByTestId('thread-settings')
    expect(sheet.textContent).toContain('New side chat')
    expect(within(sheet).getByTestId('thread-preview-name').textContent).toBe('Under Trip')
    expect(screen.queryByTestId('row-menu')).toBeNull()
    // Cancel hands focus back to the row
    await userEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('thread-row-trip')))
  })

  it("starts a thread's first side chat from the phone's left menu, and opens it", async () => {
    const client = seed()
    // no thread here has a side chat yet, so the new one is what first nests the list
    client.store.setState((s) => {
      const threads = s.threads.filter((t) => t.id !== 'packing')
      return { ...s, threads, config: s.config ? { ...s.config, threads } : s.config }
    })
    usePhonePanel.setState({ open: 'menu', path: '/', thread: null })
    renderWith(<PhoneChrome />, client)
    const drawer = await screen.findByTestId('phone-menu')
    const menu = await hold(within(drawer).getByRole('link', { name: 'Trip' }))
    await userEvent.click(within(menu).getByRole('button', { name: ITEM }))
    const sheet = await screen.findByTestId('thread-settings')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Start side chat' }))
    await waitFor(() => expect(client.store.getState().threads.some((t) => t.parent_id === 'trip')).toBe(true))
    const made = client.store.getState().threads.find((t) => t.parent_id === 'trip') as ThreadT
    expect(made.session).toBe('dedicated')
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/t/${made.id}`))
    await waitFor(() => expect(usePhonePanel.getState().open).toBeNull())
  })
})

type Presence = ReturnType<FakeClient['store']['getState']>['presence']
const presence = (client: FakeClient, over: (p: Presence) => Partial<Presence>) =>
  act(async () => client.store.setState((s) => ({ ...s, presence: { ...s.presence, ...over(s.presence) } })))
const sessions = (client: FakeClient, enabled: boolean) =>
  act(async () =>
    client.store.setState((s) => ({
      ...s,
      config: s.config ? { ...s.config, dedicated: { ...s.config.dedicated, enabled } as never } : s.config,
    })),
  )
