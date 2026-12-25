// Where the phone's header, bell and cards meet the changes made under them: each test fails if one side of a join is lost.
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { BellButton } from '../../src/features/bell/BellButton.tsx'
import { useBellStore } from '../../src/features/bell/store.ts'
import { useBell } from '../../src/features/bell/useBell.ts'
import { noteChat, reportFromChat } from '../../src/features/bugreport/fromChat.ts'
import { openBugReport } from '../../src/features/bugreport/store.ts'
import { loadSnoozed } from '../../src/features/home/snooze.ts'
import { useParkedListSearch, useParkListSearch } from '../../src/features/search/listSearch.ts'
import { MarkAllRead } from '../../src/features/threads/MarkAllRead.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { setup } from '../cards/helpers.tsx'
import { card, world } from './world.tsx'

vi.mock('../../src/features/bugreport/store.ts', async (o) => ({ ...(await o<object>()), openBugReport: vi.fn() }))

beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: null, ghosts: [], opened: new Set() })
  vi.mocked(openBugReport).mockClear()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function Bell() {
  const { lines } = useBell()
  return (
    <>
      <output data-testid="bell-lines">{lines.map((l) => l.kind).join(',')}</output>
      <BellButton count={lines.length} fresh={false} />
    </>
  )
}
const within_ = (client: FakeClient, ui: ReactNode) =>
  render(
    <ClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </ClientProvider>,
  )
const message = (seq: number, thread_id: string) => ({ id: `m${seq}`, seq, thread_id }) as never

describe('a mark leaves what arrived later unread (#2337)', () => {
  it('Mark done in the bell sends the seq and the unread count of the tap', async () => {
    const user = userEvent.setup()
    const client = world()
    client.store.setState((s) => ({ ...s, messages: { bills: [message(5, 'bills')] }, unread: { bills: 2 } }))
    const read = vi.spyOn(client, 'markThreadRead')
    within_(client, <Bell />)
    await user.click(screen.getByRole('button', { name: 'Notifications, 1 needs you' }))
    await user.click(screen.getByRole('button', { name: 'More actions for Bills is waiting for you' }))
    await user.click(screen.getByRole('button', { name: 'Mark done' }))
    act(() =>
      client.store.setState((s) => ({
        ...s,
        messages: { bills: [message(5, 'bills'), message(9, 'bills')] },
        unread: { bills: 3 },
      })),
    )
    await user.keyboard('{Escape}')
    await waitFor(() => expect(read).toHaveBeenCalled())
    expect(read.mock.calls).toEqual([['bills', 5, { unreadThen: 2 }]])
  })

  it('Mark all read reads each thread to its own newest message', async () => {
    const user = userEvent.setup()
    const client = world()
    // a catch-up is still coming: the thread already shows a message past what the device counts as seen
    client.store.setState((s) => ({
      ...s,
      lastSeq: 3,
      serverSeq: undefined as never,
      messages: { bills: [message(41, 'bills')] },
      unread: { bills: 2 },
    }))
    const read = vi.spyOn(client, 'markThreadRead')
    within_(client, <MarkAllRead ids={['bills']} onResult={() => {}} />)
    await user.click(screen.getByRole('button', { name: 'Mark all read' }))
    expect(read.mock.calls).toEqual([['bills', 41, { needConnection: true }]])
  })
})

describe('sign-out', () => {
  it('leaves nothing of the bell, the search tab, the list search or the last chat', async () => {
    useBellStore.setState({ open: 'side', ghosts: [{ line: { key: 'thread:bills' } as never, kind: 'done' }] })
    localStorage.setItem('talos.phone-search.tab', 'files')
    localStorage.setItem('talos.phone-search.who', 'agent')
    noteChat('/t/bills')
    const parked = renderHook(() => ({ park: useParkListSearch(), read: useParkedListSearch() }), {
      wrapper: ({ children }) => <MemoryRouter>{children}</MemoryRouter>,
    })
    act(() => parked.result.current.park({ query: 'rent', run: { ended: false } }))
    parked.rerender()
    expect(parked.result.current.read?.query).toBe('rent')

    await act(() => clearLocalData(createMemoryStorage()))

    expect(useBellStore.getState()).toMatchObject({ open: null, ghosts: [] })
    expect(localStorage.getItem('talos.phone-search.tab')).toBeNull()
    expect(localStorage.getItem('talos.phone-search.who')).toBeNull()
    parked.rerender()
    expect(parked.result.current.read).toBeUndefined()
    const go = vi.fn()
    await reportFromChat(go)
    expect(go).not.toHaveBeenCalled()
    expect(openBugReport).toHaveBeenCalledWith(null, { noChat: true })
  })
})

describe('the bell’s snooze ends before its card does', () => {
  const openCardMenu = async (minutes: number) => {
    const user = userEvent.setup()
    const expires = Date.now() + minutes * 60_000
    const c = card({ expires_at: new Date(expires).toISOString() })
    within_(world([c]), <Bell />)
    await user.click(screen.getByRole('button', { name: 'Notifications, 2 need you' }))
    const menu = screen
      .getAllByRole('button', { name: /^More actions for / })
      .find((b) => !b.getAttribute('aria-label')?.includes('Bills'))
    await user.click(menu as HTMLElement)
    return { user, c, expires }
  }

  it('comes back five minutes before the card expires', async () => {
    const { user, c, expires } = await openCardMenu(20)
    await user.click(screen.getByRole('button', { name: 'Snooze' }))
    await user.click(screen.getByRole('button', { name: /^Shortly before it runs out/ }))
    expect(loadSnoozed(Date.now()).get(c.id)).toBeLessThanOrEqual(expires - 5 * 60_000 + 1000)
  })
})
