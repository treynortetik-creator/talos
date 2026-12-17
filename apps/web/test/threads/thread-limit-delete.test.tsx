// The thread limit counts live threads only, the limit message sits beside the disabled Create button (also on a phone), and an
// ARCHIVED thread can be deleted from its settings behind a confirm card (docs/THREADS.md "Limit and Delete").
import { AgentConfig, type AgentConfigT, type ThreadT } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadEditor } from '../../src/features/threads/manage/ThreadEditor.tsx'
import { archiveNote, threadLimit } from '../../src/features/threads/manage/threadLimit.ts'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { NewThread } from '../../src/features/threads/ThreadSettings.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { LocationProbe, makeCard, renderWith, setup } from '../cards/helpers.tsx'

const realWidth = window.innerWidth
const realHeight = window.innerHeight
beforeEach(() => {
  Object.assign(window, { innerWidth: 393, innerHeight: 852 }) // a phone: the editor is a bottom sheet
})
afterEach(() => {
  cleanup()
  Object.assign(window, { innerWidth: realWidth, innerHeight: realHeight })
})

const mk = (id: string, order: number, archived: boolean): ThreadT => ({
  id,
  name: `Thread ${id}`,
  kind: 'agent',
  order,
  notify: 'all',
  archived,
  created_at: '2030-01-01T00:00:00.000Z',
})

/** A Mac with `live` unarchived agent threads and `archived` archived ones besides the stock ones. `deletes: false` plays an older Mac (no `deleted_threads` in its config). */
function seed(live: number, archived: number, deletes = true): FakeClient {
  const c = setup()
  const cur = c.store.getState().config as AgentConfigT
  const extra = [
    ...Array.from({ length: live }, (_, i) => mk(`live_${i}`, 10 + i, false)),
    ...Array.from({ length: archived }, (_, i) => mk(`old_${i}`, 100 + i, true)),
  ]
  const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, ...extra] })
  c.store.setState((s) => ({
    ...s,
    // an older Mac sends no `deleted_threads`; a Mac that deletes always does, even as an empty list
    config: deletes
      ? { ...next, deleted_threads: next.deleted_threads ?? [] }
      : { ...next, deleted_threads: undefined },
    threads: next.threads,
    presence: { ...s.presence, bridge_online: true },
  }))
  return c
}
const liveCount = (c: FakeClient) => c.store.getState().threads.filter((t) => !t.archived).length
const sent = (c: FakeClient) => c.sent.filter((f) => f.type === 'config.patch')

describe('the archive note follows the cap', () => {
  it('while the Mac counts archived threads, archiving does not claim to free a place; once it stops, it does', () => {
    expect(archiveNote(true, false, true)).toContain('delete it once it is archived to free its place')
    expect(archiveNote(true, false, true)).not.toContain('frees its place')
    expect(archiveNote(true, false, false)).toContain('frees its place')
    expect(archiveNote(true, true)).toContain('delete it for good')
    expect(archiveNote(false, false)).toContain("can't delete a thread yet")
  })
})

describe('the limit message', () => {
  it('sits in the footer beside the disabled Create button, on a phone, and says how to make room', () => {
    const c = seed(0, 0)
    c.store.setState((s) => ({
      threads: [...s.threads, ...Array.from({ length: 40 }, (_, i) => mk(`x_${i}`, 50 + i, false))],
    }))
    renderWith(<ThreadEditor open onOpenChange={() => {}} />, c)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'One more' } })
    const create = screen.getByRole('button', { name: 'Create thread' }) as HTMLButtonElement
    const note = screen.getByTestId('thread-limit-note')
    expect(create.disabled).toBe(true)
    expect(note.textContent).toBe(
      'You have 40 threads, including archived ones. Archive a thread, then delete it, to make room.',
    )
    // the same sticky footer as the button: in view whenever the button is, never down the page
    expect(note.parentElement).toBe(create.parentElement)
    expect(create.getAttribute('aria-describedby')).toBe(note.id)
  })

  it('counts archived threads while the Mac enforces the total (#1825): 12 archived among 40 is full, and says delete one', () => {
    const c = seed(26, 12) // 26 + 12 + the two stock threads = 40
    renderWith(<ThreadEditor open onOpenChange={() => {}} />, c)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'One more' } })
    expect((screen.getByRole('button', { name: 'Create thread' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('thread-limit-note').textContent).toBe(
      'You have 40 threads, including archived ones. Delete an archived thread to make room.',
    )
  })

  it('a thread can be made while under the total, and, once the cap is lifted, with archived ones over it', () => {
    const c = seed(20, 12)
    renderWith(<ThreadEditor open onOpenChange={() => {}} />, c)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Fits' } })
    expect((screen.getByRole('button', { name: 'Create thread' }) as HTMLButtonElement).disabled).toBe(false)
    const over = Array.from({ length: 44 }, (_, i) => mk(`z_${i}`, i, i >= 20))
    expect(threadLimit(over, true).full).toBe(true)
    expect(threadLimit(over, true, false).full).toBe(false) // the follow-up flips only the Mac's total
  })

  it('an older Mac still counts every thread, and the note says to update it', () => {
    const c = seed(0, 0, false)
    c.store.setState((s) => ({
      threads: [...s.threads, ...Array.from({ length: 40 }, (_, i) => mk(`x_${i}`, 50 + i, i % 2 === 0))],
    }))
    renderWith(<ThreadEditor open onOpenChange={() => {}} />, c)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'One more' } })
    expect(screen.getByTestId('thread-limit-note').textContent).toContain('Archived threads count too')
  })

  it('the + button says so before the form opens', () => {
    const c = seed(0, 0)
    c.store.setState((s) => ({
      threads: [...s.threads, ...Array.from({ length: 40 }, (_, i) => mk(`x_${i}`, 50 + i, false))],
    }))
    renderWith(<NewThread compact />, c)
    expect(screen.getByTestId('new-thread').getAttribute('title')).toContain(
      'Archive a thread, then delete it, to make room.',
    )
  })
})

function page(c: FakeClient, id: string) {
  const t = c.store.getState().threads.find((x) => x.id === id) as ThreadT
  return render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={c}>
        <MemoryRouter>
          <ThreadOverviewPage thread={t} tab="settings" />
          <LocationProbe />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
}

describe('Delete for an archived thread', () => {
  it.each([
    ['an empty list', [] as string[], true],
    ['a list of earlier ids', ['gone_a'], true],
    ['no key at all', undefined, false],
  ])('the Delete button follows the config key: %s', (_name, key, shown) => {
    const c = seed(0, 1)
    c.store.setState((s) => ({ config: { ...(s.config as AgentConfigT), deleted_threads: key } }))
    page(c, 'old_0')
    expect(screen.queryByTestId('delete-thread') !== null).toBe(shown)
  })

  it('asks first, naming the thread and what goes, then deletes only that thread and leaves the rest', async () => {
    const c = seed(3, 2)
    const before = liveCount(c)
    page(c, 'old_0')
    await userEvent.click(screen.getByTestId('delete-thread'))
    const card = screen.getByTestId('delete-thread-confirm')
    expect(card.textContent).toContain('Delete “Thread old_0”?')
    expect(card.textContent).toContain('history from Talos')
    expect(card.textContent).toContain('Your files and folders on the computer are not touched')
    expect(sent(c)).toHaveLength(0) // nothing sent until the owner confirms
    await userEvent.click(within(card).getByRole('button', { name: /Delete “Thread old_0” for good/ }))
    await waitFor(() => expect(c.store.getState().threads.some((t) => t.id === 'old_0')).toBe(false))
    expect(c.store.getState().threads.some((t) => t.id === 'old_1')).toBe(true) // the other archived one stays
    expect(liveCount(c)).toBe(before) // frees no live place: it was never counted
    expect(sent(c)).toHaveLength(1)
  })

  it('with a card waiting in the thread, Delete is disabled and says to answer or dismiss it first', () => {
    const c = seed(0, 1)
    c.store.setState({ cards: [makeCard({ thread_id: 'old_0' })] })
    page(c, 'old_0')
    expect((screen.getByTestId('delete-thread') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('delete-waiting-cards').textContent).toContain(
      'Answer or dismiss its waiting cards first',
    )
  })

  it('Cancel sends nothing and keeps the thread', async () => {
    const c = seed(1, 1)
    page(c, 'old_0')
    await userEvent.click(screen.getByTestId('delete-thread'))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('delete-thread-confirm')).toBeNull()
    expect(sent(c)).toHaveLength(0)
    expect(c.store.getState().threads.some((t) => t.id === 'old_0')).toBe(true)
  })

  it('is not offered for an active thread, the default thread, Main or the inbox', () => {
    const c = seed(1, 0)
    for (const id of ['live_0', 'general', 'inbox']) {
      page(c, id)
      expect(screen.queryByTestId('delete-thread'), id).toBeNull()
      cleanup()
    }
  })

  it('is not offered when the Mac’s config has no deleted_threads (an older Mac), and the note says archive only', () => {
    const c = seed(0, 1, false)
    page(c, 'old_0')
    expect(screen.queryByTestId('delete-thread')).toBeNull()
    expect(screen.getByTestId('archive-only-note').textContent).toContain("can't delete a thread yet")
  })

  it('the Mac refusing it shows in words, and the thread stays', async () => {
    const c = seed(0, 1)
    vi.spyOn(c, 'patchConfig').mockRejectedValueOnce(new Error('can\'t delete thread "old_0": archive it first'))
    page(c, 'old_0')
    await userEvent.click(screen.getByTestId('delete-thread'))
    await userEvent.click(screen.getByRole('button', { name: /for good/ }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("can't delete thread"))
    expect(c.store.getState().threads.some((t) => t.id === 'old_0')).toBe(true)
  })
})

describe('a deleted thread’s id', () => {
  it('a new thread with the same name gets another id', async () => {
    const c = seed(0, 1)
    page(c, 'old_0')
    await userEvent.click(screen.getByTestId('delete-thread'))
    await userEvent.click(screen.getByRole('button', { name: /for good/ }))
    await waitFor(() => expect(c.store.getState().threads.some((t) => t.id === 'old_0')).toBe(false))
    expect(c.store.getState().config?.deleted_threads).toEqual(['old_0'])
    cleanup()
    renderWith(<ThreadEditor open onOpenChange={() => {}} />, c)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'old_0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
    await waitFor(() => expect(c.store.getState().threads.some((t) => t.name === 'old_0')).toBe(true))
    expect(c.store.getState().threads.find((t) => t.name === 'old_0')?.id).toBe('old_0_2')
  })
})
