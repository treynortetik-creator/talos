import { AgentConfig, type AgentConfigT, SUBTHREADS_FEATURE, type ThreadT } from '@talos-app/protocol'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { MemoryRouter, Route, Routes, useMatch } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { type ActionCtx, runAction } from '../../src/features/palette/actions.ts'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { ThreadEditor } from '../../src/features/threads/manage/ThreadEditor.tsx'
import { underChoices } from '../../src/features/threads/manage/UnderPicker.tsx'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { ThreadOverviewPage, ThreadOverviewScreen } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { setSidebarCollapsed } from '../../src/features/threads/sidebarPref.ts'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { useVisibleThreads } from '../../src/features/threads/useThreads.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { DEFAULT_KEYMAP } from '../../src/lib/keymap.ts'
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

/** The list, beside the sheet a page opens for a thread it names itself (Heartbeat). */
function SheetBeside() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <ThreadList />
      <button type="button" data-testid="open-sheet" onClick={() => setOpen(true)} />
      <ThreadEditor open={open} onOpenChange={setOpen} />
    </>
  )
}
const withSheet = <SheetBeside />

const TAKEN = (n: string) => `Another thread is already called "${n}". Pick a different name.`

const T = (id: string, name: string, over: Partial<ThreadT> = {}): ThreadT => ({
  id,
  name,
  kind: 'agent',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...over,
})

let visible: ThreadT[] = []

function Probe() {
  visible = useVisibleThreads() // exactly what Shell hands the keyboard and the palette
  return null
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

const TRowMenu = (id: string, order: number, over: Partial<ThreadT> = {}) =>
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

  it('a rename typed in Thread settings says it is not saved until it is (#1625)', async () => {
    const client = setup()
    const thread = client.store.getState().threads.find((t) => t.id === 'general')!
    renderWith(<ThreadOverviewPage thread={thread} tab="settings" />, client)
    expect(screen.queryByTestId('unsaved')).toBeNull()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'kestrel' } })
    expect(screen.getByTestId('unsaved')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByTestId('unsaved')).toBeNull())
  })
})

describe('thread editor', () => {
  it('creates a side chat under the current thread with its own conversation', async () => {
    const client = setup()
    const parent = client.store.getState().threads.find((t) => t.id === 'general')!
    const created = vi.fn()
    renderWith(<ThreadEditor open parent={parent} onOpenChange={() => {}} onCreated={created} />, client)
    fireEvent.click(screen.getByRole('button', { name: 'Start side chat' }))
    await waitFor(() => expect(created).toHaveBeenCalledWith('side_chat'))
    expect(client.store.getState().threads.find((t) => t.id === 'side_chat')).toMatchObject({
      parent_id: parent.id,
      session: 'dedicated',
    })
  })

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

  it('saves only the first name when Enter is pressed again during creation', async () => {
    const client = setup()
    const gate = Promise.withResolvers<void>()
    const apply = client.patchConfig.bind(client)
    const patch = vi.spyOn(client, 'patchConfig').mockImplementation(async (...args) => {
      await gate.promise
      return apply(...args)
    })
    const created = vi.fn()
    renderWith(<Host created={created} />, client)
    const field = screen.getByLabelText('Name')
    fireEvent.change(field, { target: { value: 'First name' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    fireEvent.change(field, { target: { value: 'Newer name 🌙 שלום' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await act(async () => {
      gate.resolve()
      await patch.mock.results[0]?.value
    })
    expect(patch).toHaveBeenCalledTimes(1)
    expect(created).toHaveBeenCalledTimes(1)
    expect(client.store.getState().threads.some((thread) => thread.name === 'First name')).toBe(true)
  })
})

describe('thread name taken', () => {
  async function withTwo() {
    const client = setup()
    const created = vi.fn()
    const view = renderWith(<ThreadEditor open onOpenChange={() => {}} onCreated={created} />, client)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Errands' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
    await waitFor(() => expect(created).toHaveBeenCalled())
    view.unmount()
    return client
  }

  it('Thread settings: a name another thread has shows the sentence inline and does not save', async () => {
    const client = await withTwo()
    const thread = client.store.getState().threads.find((t) => t.id === 'errands')!
    const patch = vi.spyOn(client, 'patchConfig')
    renderWith(<ThreadOverviewPage thread={thread} tab="settings" />, client)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: ' general ' } })
    expect(screen.getByTestId('thread-name-issue').textContent).toBe(TAKEN('general'))
    expect(screen.getByLabelText('Name').getAttribute('aria-invalid')).toBe('true')
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Enter' }) // Enter must not save it either
    expect(patch).not.toHaveBeenCalled()
    expect(client.store.getState().threads.find((t) => t.id === 'errands')?.name).toBe('Errands')
  })

  it('New thread: a taken name shows the sentence and Create does nothing; an empty field says it needs a name', async () => {
    const client = setup()
    const created = vi.fn()
    const patch = vi.spyOn(client, 'patchConfig')
    renderWith(<ThreadEditor open onOpenChange={() => {}} onCreated={created} />, client)
    expect(screen.queryByTestId('thread-name-issue')).toBeNull() // a fresh, untouched field is not scolded
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'GENERAL' } })
    expect(screen.getByTestId('thread-name-issue').textContent).toBe(TAKEN('GENERAL'))
    fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
    fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Enter' })
    expect(patch).not.toHaveBeenCalled()
    expect(created).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '  ' } })
    expect(screen.getByTestId('thread-name-issue').textContent).toBe('A thread needs a name.')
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

  describe('the limit message', () => {
    it('counts archived threads while the Mac enforces the total (#1825): 12 archived among 40 is full, and says delete one', () => {
      const c = seed(26, 12) // 26 + 12 + the two stock threads = 40
      renderWith(<ThreadEditor open onOpenChange={() => {}} />, c)
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'One more' } })
      expect((screen.getByRole('button', { name: 'Create thread' }) as HTMLButtonElement).disabled).toBe(true)
      expect(screen.getByTestId('thread-limit-note').textContent).toMatch(/40 threads.*delete an archived thread/i)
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

    it('is not offered by an older Mac, which would keep the messages', () => {
      page(seed(0, 1, false), 'old_0')
      expect(screen.queryByTestId('delete-thread')).toBeNull()
      expect(screen.getByTestId('archive-only-note')).toBeTruthy()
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
})

describe('threads clarity', () => {
  beforeEach(() => localStorage.clear())

  describe('threads list', () => {
    it('a thread named Constructor from the list gets constructor_thread and the list renders', async () => {
      const client = setup()
      renderWith(withSheet, client, '/threads')
      await userEvent.click(screen.getByTestId('open-sheet'))
      await userEvent.type(await screen.findByLabelText('Name'), 'Constructor')
      await userEvent.click(screen.getByRole('button', { name: 'Create thread' }))
      await waitFor(() => expect(client.store.getState().threads.some((t) => t.id === 'constructor_thread')).toBe(true))
      expect(await screen.findByTestId('thread-row-constructor_thread')).toBeTruthy()
    })

    it('creates a thread from the sheet', async () => {
      const client = setup()
      renderWith(withSheet, client, '/threads')
      await userEvent.click(screen.getByTestId('open-sheet'))
      await userEvent.type(await screen.findByLabelText('Name'), 'Trip planning')
      await userEvent.click(screen.getByRole('button', { name: 'Orange color' }))
      await userEvent.click(screen.getByRole('button', { name: 'Plane icon' }))
      await userEvent.click(screen.getByRole('button', { name: 'Create thread' }))
      await waitFor(() => expect(client.store.getState().threads.some((t) => t.name === 'Trip planning')).toBe(true))
      const t = client.store.getState().threads.find((x) => x.name === 'Trip planning')
      expect(t).toMatchObject({ id: 'trip_planning', color: 'orange', icon: 'plane' })
    })
  })

  /** The thread screen, with its "..." menu going on to the Overview page where the settings are. */
  function renderThread(client: FakeClient) {
    return render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/t/general']}>
          <Routes>
            <Route path="/t/:thread" element={<ThreadScreen />} />
            <Route path="/t/:thread/overview" element={<ThreadOverviewScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
  }
  /** "..." > Thread settings, then the tab the field is on. */
  async function openSettings(tab: 'Settings' | 'Instructions' = 'Settings') {
    await userEvent.click(await screen.findByTestId('thread-settings-trigger'))
    await userEvent.click(await screen.findByTestId('thread-settings-open'))
    await userEvent.click(await screen.findByRole('tab', { name: tab }))
  }

  describe('thread screen', () => {
    const open = () => {
      const client = setup()
      renderThread(client)
      return client
    }

    it('sets the notify level from the settings', async () => {
      const client = open()
      await openSettings()
      await userEvent.click(await screen.findByRole('button', { name: 'Off' }))
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(client.store.getState().threads.find((t) => t.id === 'general')?.notify).toBe('off'))
    })

    it('renames and archives', async () => {
      const client = open()
      await openSettings()
      const input = await screen.findByLabelText('Name')
      fireEvent.change(input, { target: { value: 'Main' } })
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(client.store.getState().threads.find((t) => t.id === 'general')?.name).toBe('Main'))
    })

    it('saves "what goes here" as the thread topic (the agent reads it); it is read again in the settings, not under the header', async () => {
      const client = open()
      await openSettings('Instructions')
      const box = await screen.findByLabelText('What goes here')
      await userEvent.type(box, 'Weekly planning')
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(client.store.getState().threads.find((t) => t.id === 'general')?.topic).toBe('Weekly planning'),
      )
      expect(screen.queryByTestId('thread-purpose')).toBeNull() // no description line under the header any more
      cleanup() // a fresh page reads the saved topic back from the thread
      const saved = client.store.getState().threads.find((t) => t.id === 'general')
      if (!saved) throw new Error('no general thread')
      render(
        <ClientProvider client={client}>
          <MemoryRouter>
            <ThreadOverviewPage thread={saved} tab="instructions" />
          </MemoryRouter>
        </ClientProvider>,
      )
      expect((await screen.findByLabelText('What goes here')).textContent).toBe('Weekly planning')
    })

    it('the default thread cannot be archived until another is the default', async () => {
      open()
      await openSettings()
      expect((await screen.findByRole('button', { name: 'Archive thread' })).hasAttribute('disabled')).toBe(true)
    })
  })
})

// Thread settings → Under (sub-threads): which threads it offers, that it writes parent_id through the normal config.patch
// (null to take a thread out), and that the Mac's refusal shows in its own words with the choice back on what is saved.
describe('under picker', () => {
  afterEach(cleanup)
  const EXTRA = [
    T('work', 'Work'),
    T('daily', 'Daily'),
    T('trip', 'Trip'),
    T('visas', 'Visas', { parent_id: 'trip' }),
    T('old', 'Old', { archived: true }),
  ]

  function client(features: string[] = [SUBTHREADS_FEATURE]): FakeClient {
    const c = setup()
    const cur = c.store.getState().config as AgentConfigT
    const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, ...EXTRA] })
    const presence = c.store.getState().presence
    c.store.setState({
      config: next,
      threads: next.threads,
      presence: { ...presence, bridge_online: true, features: [...(presence.features ?? []), ...features] },
    })
    return c
  }
  const thread = (c: FakeClient, id: string) => c.store.getState().threads.find((t) => t.id === id) as ThreadT

  function open(c: FakeClient, id: string) {
    return render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={c}>
          <MemoryRouter>
            <ThreadOverviewPage thread={thread(c, id)} tab="settings" />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
  }
  const select = () => within(screen.getByTestId('thread-under')).getByRole('combobox') as HTMLSelectElement
  const offered = () => [...select().options].filter((o) => !o.disabled).map((o) => o.value)

  describe('Under: what it offers', () => {
    it('none, or a top-level thread that is not archived, not the inbox and not itself', () => {
      const c = client()
      expect(underChoices(c.store.getState().threads, thread(c, 'daily')).map((t) => t.id)).toEqual(
        expect.arrayContaining(['general', 'work', 'trip']),
      )
      open(c, 'daily')
      const ids = offered()
      expect(ids[0]).toBe('') // No thread (top level)
      expect(ids).toEqual(expect.arrayContaining(['work', 'trip', 'general']))
      for (const never of ['daily', 'visas', 'old', 'inbox']) expect(ids).not.toContain(never)
    })
  })

  describe('Under: what it writes', () => {
    it('picking Work writes parent_id through config.patch', async () => {
      const c = client()
      open(c, 'daily')
      await act(async () => fireEvent.change(select(), { target: { value: 'work' } }))
      await waitFor(() => expect(thread(c, 'daily').parent_id).toBe('work'))
      expect(select().value).toBe('work')
    })

    it('"No thread" takes a sub-thread out: the patch says null, so the Mac does not keep the old parent', async () => {
      const c = client()
      const sent: Array<Record<string, unknown>> = []
      const real = c.patchConfig.bind(c)
      c.patchConfig = (patch) => {
        sent.push(patch)
        return real(patch)
      }
      open(c, 'visas')
      expect(select().value).toBe('trip')
      await act(async () => fireEvent.change(select(), { target: { value: '' } }))
      await waitFor(() => expect(thread(c, 'visas').parent_id).toBeUndefined())
      expect(sent).toHaveLength(1)
      const wire = ((sent[0]?.threads ?? []) as Array<Record<string, unknown>>).find((t) => t.id === 'visas')
      expect(wire).toHaveProperty('parent_id', null)
    })

    it("the Mac's refusal shows in its own words, and the choice goes back to what is saved", async () => {
      const c = client()
      const reason = 'thread "daily": a sub-thread\'s folder must be inside its parent\'s folder'
      c.failNextPatchWith('bad_frame', reason)
      const said = "A sub-thread's folder must be inside its parent's folder" // without the thread's id
      open(c, 'daily')
      await act(async () => fireEvent.change(select(), { target: { value: 'work' } }))
      await waitFor(() =>
        expect(screen.getAllByRole('alert').map((a) => a.textContent)).toContainEqual(expect.stringContaining(said)),
      )
      expect(screen.getAllByRole('alert').filter((a) => a.textContent?.includes(said))).toHaveLength(1) // shown once
      expect(thread(c, 'daily').parent_id).toBeUndefined()
      expect(select().value).toBe('')
    })
  })
})

// Ctrl/Cmd+1..9 open "thread N". The sidebar tells a screen reader each row's chord ("Ctrl+2") and numbers the rows it
// draws: the threads without the Inbox, which has its own row at the bottom. The keyboard (Shell) and the palette count in
// `useVisibleThreads()`, which still holds the Inbox at its config slot. The Inbox is the second thread of a new config
// and keeps its slot through every reorder, so each thread made after it is announced one number lower than the chord
// that really opens it: the row that says Ctrl+2 is opened by Ctrl+3, and Ctrl+2 opens the Inbox.
describe('thread number chord matches sidebar', () => {
  const work: ThreadT = {
    id: 'work',
    name: 'Work',
    kind: 'fixed',
    order: 2, // where ThreadEditor puts a new thread: after everything, the Inbox included
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
  }

  describe('thread number chords', () => {
    it('the chord a sidebar row announces is the chord that opens that thread', async () => {
      const client = setup({ cards: [] })
      // the seed config is General (order 0), Inbox (order 1); the owner adds Work
      client.store.setState((s) => ({ ...s, threads: [...s.threads, work] }))
      renderWith(
        <>
          <Sidebar />
          <Probe />
        </>,
        client,
      )
      const row = await screen.findByRole('link', { name: /Work/ })
      const announced = /Ctrl\+(\d)/.exec(row.textContent ?? '')?.[1]
      expect(announced).toBe('2') // the second row of the list

      const nav = vi.fn()
      const ctx = { nav, threads: visible, currentThreadId: null, topCardId: null } as unknown as ActionCtx
      const entry = DEFAULT_KEYMAP.find((e) => e.id === `thread${announced}`)
      expect(entry).toBeTruthy()
      if (entry) runAction(entry.act, ctx)
      expect(nav).toHaveBeenCalledWith('/t/work')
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

    it('a near miss beside the rows does not make the window open the file', async () => {
      renderWith(<Sidebar />, setup())
      await general()
      const drop = createEvent.drop(document.body, { dataTransfer: dt([file('a.txt')]) })
      fireEvent(document.body, drop)
      expect(drop.defaultPrevented).toBe(true)
      expect(screen.getByTestId('location').textContent).toBe('/')
      // a file picker on screen (Report a problem) still takes a file dropped on it
      const picker = document.body.appendChild(Object.assign(document.createElement('input'), { type: 'file' }))
      const picked = createEvent.drop(picker, { dataTransfer: dt([file('a.png', 'image/png')]) })
      fireEvent(picker, picked)
      picker.remove()
      expect(picked.defaultPrevented).toBe(false)
    })
  })
})

// The press-and-hold menu on a thread row can start a side chat, which on a phone had no button at all, and it keeps 12 px
// from the screen's edge. The side chat sheet, from here or from the header's menu, outlives whatever changes behind it.
describe('row menu phone', () => {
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

  function seed(over: { sessions?: boolean; subthreads?: boolean } = {}): FakeClient {
    const client = setup()
    const threads = [
      TRowMenu('inbox', 0, { kind: 'system' }),
      TRowMenu('general', 1),
      TRowMenu('trip', 2),
      TRowMenu('notes', 3),
      TRowMenu('packing', 4, { parent_id: 'notes' }),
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
})
