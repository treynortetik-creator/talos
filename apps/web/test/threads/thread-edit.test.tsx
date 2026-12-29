import { AgentConfig, type AgentConfigT, type ThreadT } from '@talos-app/protocol'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { MemoryRouter, useMatch } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { ThreadEditor } from '../../src/features/threads/manage/ThreadEditor.tsx'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { setSidebarCollapsed } from '../../src/features/threads/sidebarPref.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { LocationProbe, makeCard, renderWith, setup } from '../cards/helpers.tsx'

function Host({ created }: { created: (id: string) => void }) {
  const [open, setOpen] = useState(true)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Add
      </button>
      <ThreadEditor open={open} onOpenChange={setOpen} onCreated={created} />
    </>
  )
}

const storage = createMemoryStorage()

/** The open thread's message box, as the thread screen shows it. */
function OpenThread() {
  const id = useMatch('/t/:thread')?.params.thread
  return id ? (
    <StorageProvider storage={storage}>
      <Composer threadId={id} placeholder="Message" />
    </StorageProvider>
  ) : null
}

describe('name typed fast', () => {
  it('Create sends the name as the field holds it, even when the last keys have not reached the form state (#1625)', async () => {
    const client = setup()
    const created = vi.fn()
    renderWith(<ThreadEditor open onOpenChange={() => {}} onCreated={created} />, client)
    const field = screen.getByLabelText('Name') as HTMLInputElement
    fireEvent.change(field, { target: { value: 'egret' } })
    // the rest of the name is in the field, but its change has not been handled yet
    field.value = 'egretta'
    fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
    await waitFor(() => expect(created).toHaveBeenCalled())
    expect(client.store.getState().threads.find((t) => t.id === created.mock.calls[0]?.[0])?.name).toBe('egretta')
  })
})

describe('thread editor', () => {
  it.each(['applied', 'refused'])('keeps the next draft when the earlier write is %s', async (outcome) => {
    const client = setup()
    const gate = Promise.withResolvers<void>()
    const apply = client.patchConfig.bind(client)
    const patch = vi.spyOn(client, 'patchConfig').mockImplementationOnce(async (...args) => {
      await gate.promise
      if (outcome === 'refused') throw new Error('Write failed')
      return apply(...args)
    })
    const created = vi.fn()
    renderWith(<Host created={created} />, client)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'First project' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
    expect(patch).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByText('Add'))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Second project' } })
    await act(async () => {
      gate.resolve()
      await patch.mock.results[0]?.value?.catch(() => {})
    })
    expect(client.store.getState().threads.some((thread) => thread.name === 'First project')).toBe(
      outcome === 'applied',
    )
    expect(created).not.toHaveBeenCalled()
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Second project')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

// The thread limit counts live threads only, the limit message sits beside the disabled Create button (also on a phone), and an
// ARCHIVED thread can be deleted from its settings behind a confirm card (docs/THREADS.md "Limit and Delete").
describe('thread limit delete', () => {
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
    it('asks first, naming the thread and what goes, then deletes only that thread and leaves the rest', async () => {
      const c = seed(3, 2)
      const before = liveCount(c)
      page(c, 'old_0')
      await userEvent.click(screen.getByTestId('delete-thread'))
      const card = screen.getByTestId('delete-thread-confirm')
      expect(card.textContent).toContain('Delete “Thread old_0”?')
      expect(card.textContent).toContain('messages from Talos')
      expect(card.textContent).toContain('your folders are not touched')
      expect(sent(c)).toHaveLength(0) // nothing sent until the owner confirms
      await userEvent.click(within(card).getByRole('button', { name: 'Delete for good' }))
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

    it('is not offered for an active thread, the default thread, Main or the inbox', () => {
      const c = seed(1, 0)
      for (const id of ['live_0', 'general', 'inbox']) {
        page(c, id)
        expect(screen.queryByTestId('delete-thread'), id).toBeNull()
        cleanup()
      }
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
})

// Dropping a file or picture on a thread's row opens that thread with the file in its message box, ready to send.
describe('drop file on thread row', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    setSidebarCollapsed(false)
    usePhonePanel.setState({ open: null })
    useComposerStore.setState({ chips: {}, dropped: {}, dropFocus: {}, notices: {} })
  })
  const file = (name: string, type = 'text/plain') => new File(['x'], name, { type })
  const dt = (files: File[], types = ['Files']) => ({ types, files, items: [], dropEffect: 'none' })
  const general = () => screen.findByRole('link', { name: /General/ })

  describe('a file dropped on a thread row', () => {
    it('opens the thread with every file attached and the message box ready', async () => {
      renderWith(
        <>
          <Sidebar />
          <OpenThread />
        </>,
        setup(),
      )
      const row = await general()
      fireEvent.dragEnter(row, { dataTransfer: dt([]) })
      expect(screen.getByTestId('row-drop-general')).toBeTruthy()
      const drop = createEvent.drop(row, { dataTransfer: dt([file('notes.txt'), file('cat.png', 'image/png')]) })
      fireEvent(row, drop)
      expect(drop.defaultPrevented).toBe(true) // else the window opens the file itself
      expect(screen.queryByTestId('row-drop-general')).toBeNull()
      expect(screen.getByTestId('location').textContent).toBe('/t/general')
      await waitFor(() => expect(screen.getAllByTestId('chip')).toHaveLength(2))
      expect(screen.getByText('notes.txt')).toBeTruthy()
      expect(screen.getByText('cat.png')).toBeTruthy()
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Message')))
    })
  })
})
