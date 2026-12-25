import { MEMORY_ROOTS_WORDING, SECRET_CARD_FEATURE, SECRET_WORDING } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { MediaRetentionSection, removalWarning } from '../../src/features/settings/MediaRetentionSection.tsx'
import { MemoryFoldersSection } from '../../src/features/settings/MemoryFoldersSection.tsx'
import { SAVED_KEYS_EMPTY, SavedKeysSection } from '../../src/features/settings/SavedKeysSection.tsx'
import { NotificationsSection } from '../../src/features/settings/sections.tsx'
import { ShareTokensPanel } from '../../src/features/share/index.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { createFakeMemoryFolders } from '../../src/lib/fakeMemoryFolders.ts'
import { createHttp } from '../../src/lib/http.ts'
import { createSocketMemoryFolders, toMemoryFolders } from '../../src/lib/socketMemoryFolders.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { AT, statusOf } from '../health/status.ts'
import { armed } from '../helpers/arm.ts'

// Settings > Storage (bug hunt core #19): keep forever is the default; a shorter time asks first, with what it would remove
// as the Mac counted it, and a longer one does not.
describe('media retention', () => {
  /** /api/status: the Mac's version, and its own count of what each choice would remove. */
  const mac = (version: string) =>
    vi.stubGlobal('fetch', async () =>
      Response.json(
        statusOf({
          bridge: { online: true, last_seen: AT, down_since: null, version },
          beat: { media_by_age: [{ days: 30, files: 12, bytes: 2_400_000_000 }] },
        }),
      ),
    )
  beforeEach(() => mac('0.1.53'))
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  describe('removalWarning', () => {
    it('without a count from the Mac still says what goes', () => {
      expect(removalWarning(90, undefined)).toContain('attachments older than 90 days')
    })

    it("names the Mac's count, that it cannot be undone, and the hour", () => {
      const w = removalWarning(30, [{ days: 30, files: 12, bytes: 2_400_000_000 }])
      expect(w).toContain('about 12 files (2.4 GB) older than 30 days')
      expect(w).toContain("They can't be downloaded again")
      expect(w).toContain('nothing is removed for an hour')
    })
  })

  describe('the Storage section', () => {
    it.each([
      [
        'Keep message attachments on your Mac',
        /Keep attachments for 30 days\?/,
        'Remove older files',
        'media_keep_days',
      ],
      ['Keep chats on your Mac', /Keep chats for 30 days\?/, 'Delete older messages', 'chat_keep_days'],
    ])('%s: forever by default, and asks before a shorter time is applied', async (row, asks, yes, field) => {
      const client = createFakeClient()
      const patch = vi.spyOn(client, 'patchConfig')
      render(
        <ClientProvider client={client}>
          <MediaRetentionSection readOnly={false} />
        </ClientProvider>,
      )
      const select = (await screen.findByLabelText(row)) as HTMLSelectElement
      await waitFor(() => expect(select.disabled).toBe(false))
      expect(select.value).toBe('forever')
      await userEvent.selectOptions(select, '30')
      expect(await screen.findByText(asks)).toBeTruthy()
      expect(patch).not.toHaveBeenCalled() // nothing applied until the owner says so
      await userEvent.click(screen.getByRole('button', { name: yes }))
      await waitFor(() => expect(patch).toHaveBeenCalledWith({ [field]: 30 }))
    })

    it('says nothing about chats while the Mac is too old to keep them for good', async () => {
      mac('0.1.52')
      render(
        <ClientProvider client={createFakeClient()}>
          <MediaRetentionSection readOnly={false} />
        </ClientProvider>,
      )
      await userEvent.selectOptions(await screen.findByLabelText('Keep message attachments on your Mac'), '30')
      await screen.findByText(/about 12 files/) // the Mac's report is here
      expect(screen.queryByLabelText('Keep chats on your Mac')).toBeNull()
    })

    it('disallows another choice while a retention change is still saving', async () => {
      const client = createFakeClient()
      let release: () => void = () => {}
      vi.spyOn(client, 'patchConfig').mockImplementation(
        () => new Promise<never>((r) => (release = () => r(undefined as never))),
      )
      render(
        <ClientProvider client={client}>
          <MediaRetentionSection readOnly={false} />
        </ClientProvider>,
      )
      const select = (await screen.findByLabelText('Keep message attachments on your Mac')) as HTMLSelectElement
      await waitFor(() => expect(select.disabled).toBe(false))
      await userEvent.selectOptions(select, '30')
      await userEvent.click(screen.getByRole('button', { name: 'Remove older files' }))
      await waitFor(() => expect(select.disabled).toBe(true))
      release()
      await waitFor(() => expect(select.disabled).toBe(false))
    })

    it('prevents a shorter retention patch if Storage becomes read-only during confirmation', async () => {
      const client = createFakeClient()
      const patch = vi.spyOn(client, 'patchConfig')
      const storage = (readOnly: boolean) => (
        <ClientProvider client={client}>
          <MediaRetentionSection readOnly={readOnly} />
        </ClientProvider>
      )
      const view = render(storage(false))
      await userEvent.selectOptions(screen.getByLabelText('Keep message attachments on your Mac'), '30')
      expect(screen.getByRole('button', { name: 'Remove older files' })).toBeTruthy()
      view.rerender(storage(true))
      const confirm = screen.queryByRole('button', { name: 'Remove older files' })
      if (confirm) await userEvent.click(confirm)
      expect(patch).not.toHaveBeenCalled()
    })
  })
})

describe('memory folder picker', () => {
  it('clears the saved confirmation when a box is checked after saving', async () => {
    const client = setup()
    vi.spyOn(client.memoryFolders!, 'list').mockResolvedValue({
      chosen: [],
      folders: [
        { name: 'notes', notes: 1 },
        { name: 'journal', notes: 2 },
      ],
    } as never)
    vi.spyOn(client.memoryFolders!, 'set').mockResolvedValue({
      chosen: ['notes'],
      folders: [
        { name: 'notes', notes: 1 },
        { name: 'journal', notes: 2 },
      ],
    } as never)
    renderWith(<MemoryFoldersSection readOnly={false} />, client)
    fireEvent.click(await screen.findByRole('checkbox', { name: /^notes/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/^Saved\./)).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: /^journal/ }))
    expect(screen.queryByText(/^Saved\./)).toBeNull()
  })

  it('keeps still-listed checked folders when a save is refused because one was renamed', async () => {
    const client = setup()
    vi.spyOn(client.memoryFolders!, 'list').mockResolvedValue({
      chosen: [],
      folders: [
        { name: 'notes', notes: 1 },
        { name: 'journal', notes: 2 },
      ],
    } as never)
    vi.spyOn(client.memoryFolders!, 'set').mockResolvedValue({
      chosen: [],
      folders: [
        { name: 'archive', notes: 1 },
        { name: 'journal', notes: 2 },
      ],
      error: "One of those folders isn't in your agent folder any more. Pick again.",
    } as never)
    renderWith(<MemoryFoldersSection readOnly={false} />, client)
    fireEvent.click(await screen.findByRole('checkbox', { name: /^journal/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /^notes/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Pick again')
    expect((screen.getByRole('checkbox', { name: /^journal/ }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('checkbox', { name: /^archive/ }) as HTMLInputElement).checked).toBe(false)
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('does not save over a folder another tab saved: it shows the newer choice and asks to review', async () => {
    const client = setup()
    const folders = [
      { name: 'notes', notes: 1 },
      { name: 'journal', notes: 2 },
    ]
    const list = vi.spyOn(client.memoryFolders!, 'list')
    list.mockResolvedValueOnce({ chosen: [], folders } as never)
    const set = vi.spyOn(client.memoryFolders!, 'set').mockResolvedValue({ chosen: ['journal'], folders } as never)
    renderWith(<MemoryFoldersSection readOnly={false} />, client)
    fireEvent.click(await screen.findByRole('checkbox', { name: /^journal/ }))
    // another tab saved notes meanwhile
    list.mockResolvedValue({ chosen: ['notes'], folders } as never)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toContain('another')
    expect(set).not.toHaveBeenCalled()
    expect((screen.getByRole('checkbox', { name: /^notes/ }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('checkbox', { name: /^journal/ }) as HTMLInputElement).checked).toBe(true)
  })

  it('keeps an unsaved folder choice when the Mac reconnects with the same listing', async () => {
    const client = setup()
    const list = vi.spyOn(client.memoryFolders!, 'list')
    renderWith(<MemoryFoldersSection readOnly={false} />, client)
    const notes = (await screen.findByText('notes')).closest('label')!.querySelector('input')!
    fireEvent.click(notes)
    expect(notes.checked).toBe(true)
    const online = (value: boolean) =>
      act(() => client.store.setState((s) => ({ presence: { ...s.presence, bridge_online: value } })))
    online(false)
    online(true)
    expect(list).toHaveBeenCalledTimes(2)
    await act(async () => {
      await list.mock.results[1]!.value
    })
    expect(notes.checked).toBe(true)
  })
})

// Settings -> Memory folders, the app's side of memory.folders / memory.roots_set: the relay carries the Mac's answer and could
// write anything into it, so a name that is a path, a pick that is not what was sent, or a save that did not come back saved
// is refused, never shown as saved. An offline Mac is an error, so nothing is ever shown as saved that the Mac did not save.
describe('memory folders', () => {
  const ok = { folders: [{ name: 'notes', notes: 2 }], chosen: ['notes'], enabled: true }

  describe("the Mac's answer is checked", () => {
    it('a plain answer reads as it is', () => {
      expect(toMemoryFolders(ok)).toEqual({ ...ok, saved: false })
    })

    it.each([
      ['a path for a name', { ...ok, folders: [{ name: '../x', notes: 1 }] }],
      ['a parent for a name', { ...ok, chosen: ['..'] }],
      ['a negative count', { ...ok, folders: [{ name: 'notes', notes: -1 }] }],
      ['no list', { chosen: [], enabled: false }],
    ])('%s is refused', (_why, f) => {
      expect(() => toMemoryFolders(f as Record<string, unknown>)).toThrow(TalosClientError)
    })

    it('a save must come back saved, with exactly what was sent', () => {
      expect(() => toMemoryFolders({ ...ok, saved: true, chosen: ['notes', 'journal'] }, ['notes'])).toThrow()
      expect(() => toMemoryFolders({ ...ok }, ['notes'])).toThrow() // not saved, and no line saying why
      expect(toMemoryFolders({ ...ok, saved: true }, ['notes']).saved).toBe(true)
    })

    it('a folder two roots share is chosen once, so a written save is not refused', () => {
      const f = {
        ...ok,
        folders: [
          { name: 'notes', notes: 2 },
          { name: 'journal', notes: 1 },
        ],
        saved: true,
      }
      const r = toMemoryFolders({ ...f, chosen: ['notes', 'notes', 'journal'] }, ['notes', 'journal'])
      expect(r.chosen).toEqual(['notes', 'journal'])
    })

    it("a refused save keeps the Mac's own line", () => {
      const r = toMemoryFolders({ ...ok, error: MEMORY_ROOTS_WORDING.unknown }, ['missing'])
      expect(r).toMatchObject({ saved: false, error: MEMORY_ROOTS_WORDING.unknown })
    })

    it('the socket client sends the signed shapes the Mac reads', async () => {
      const sent: Array<Record<string, unknown>> = []
      const c = createSocketMemoryFolders({
        ask: async (frame) => {
          sent.push(frame)
          return frame.type === 'memory.roots_set' ? { ...ok, saved: true } : ok
        },
      })
      await c.list()
      await c.set(['notes', 'notes'])
      expect(sent.map((f) => f.type)).toEqual(['memory.folders', 'memory.roots_set'])
      expect(sent[1]?.names).toEqual(['notes'])
    })
  })

  describe('an offline Mac', () => {
    it('a save rejects mac_offline: never shown as saved', async () => {
      const fake = createFakeMemoryFolders({ macOnline: () => false })
      await expect(fake.set(['notes'])).rejects.toMatchObject({ code: 'mac_offline' })
    })
  })
})

// Settings -> Approvals -> Saved keys (SavedKeysSection.tsx, #2464): the plain name, the agent and the day; "Where exactly?"; Replace opens
// the same hidden field; Delete removes the file and the row, with its note beside it. Never the value. Hidden where the relay does not
// carry the private card's frames.
describe('saved keys', () => {
  afterEach(() => cleanup())

  async function mount(o: { relay?: boolean; saved?: boolean } = {}) {
    const client: FakeClient = createFakeClient()
    if (o.saved !== false) {
      const card = await client.secret.raise()
      await client.secret.give(
        { cardId: card.id, name: 'WEATHER_API_KEY', agent: 'General', pub: (card.payload as { pub: string }).pub },
        'fake-first-value',
      )
    }
    if (o.relay === false)
      client.store.setState((s) => ({ ...s, relayFeatures: s.relayFeatures.filter((f) => f !== SECRET_CARD_FEATURE) }))
    render(
      <ClientProvider client={client}>
        <SavedKeysSection />
      </ClientProvider>,
    )
    return client
  }

  describe('Settings: Saved keys', () => {
    it('lists the plain name, the agent and the day, never the value', async () => {
      await mount()
      const row = await screen.findByText('Weather key')
      const li = row.closest('li') as HTMLElement
      expect(li.textContent).toMatch(/General · Saved [A-Z][a-z]+ \d+/)
      expect(document.body.textContent).not.toContain('fake-first-value')
    })

    it('"Where exactly?" shows the real name and the file', async () => {
      await mount()
      await screen.findByText('Weather key')
      await userEvent.click(screen.getByRole('button', { name: 'Where exactly?' }))
      const where = screen.getByTestId('saved-key-where').textContent ?? ''
      expect(where).toContain('WEATHER_API_KEY')
      expect(where).toContain('/Users/alex/.config/talos/app/keys/general/WEATHER_API_KEY')
    })

    it('Delete is beside the note that it does not cancel the key itself, and removes the row', async () => {
      const client = await mount()
      const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
      expect(row.textContent).toContain(SECRET_WORDING.deleteNote)
      await userEvent.click(within(row).getByRole('button', { name: 'Delete Weather key' }))
      await waitFor(() => expect(screen.getByText(SAVED_KEYS_EMPTY)).toBeTruthy())
      expect(client.secret.calls).toContain('delete WEATHER_API_KEY')
    })

    it('Replace opens the same hidden field; Save writes the new value and the list stays', async () => {
      const client = await mount()
      const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
      await userEvent.click(within(row).getByRole('button', { name: 'Replace Weather key' }))
      const field = (await screen.findByTestId('secret-field')) as HTMLInputElement
      expect(field.type).toBe('password')
      expect(field.closest('[data-no-capture]')).toBeTruthy()
      fireEvent.change(field, { target: { value: 'fake-second-value' } })
      fireEvent.click(armed(screen.getByTestId('secret-save')))
      await waitFor(() => expect(client.secret.opened()).toBe('fake-second-value'))
      await waitFor(() => expect(screen.queryByTestId('secret-field')).toBeNull())
      expect(screen.getByText('Weather key')).toBeTruthy()
      expect(document.body.textContent).not.toContain('fake-second-value')
    })

    it('the Replace field says emptied when the page hides with a value in it, and nothing when it was empty', async () => {
      await mount()
      const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
      await userEvent.click(within(row).getByRole('button', { name: 'Replace Weather key' }))
      const field = (await screen.findByTestId('secret-field')) as HTMLInputElement
      act(() => void window.dispatchEvent(new Event('pagehide')))
      expect(screen.queryByTestId('secret-error')).toBeNull()
      fireEvent.change(field, { target: { value: 'fake-typed' } })
      act(() => void window.dispatchEvent(new Event('pagehide')))
      expect(screen.getByTestId('secret-error').textContent).toBe(SECRET_WORDING.emptied)
      expect(field.value).toBe('')
    })

    it('Cancel on a replacement empties and closes the field', async () => {
      await mount()
      const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
      await userEvent.click(within(row).getByRole('button', { name: 'Replace Weather key' }))
      fireEvent.change(await screen.findByTestId('secret-field'), { target: { value: 'x' } })
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByTestId('secret-field')).toBeNull()
    })

    it('hidden where the relay does not carry the frames', async () => {
      await mount({ relay: false })
      await act(async () => {})
      expect(screen.queryByTestId('saved-keys')).toBeNull()
    })

    it('a replacement field the Mac no longer has says so, says the old value is unchanged, and offers Replace again', async () => {
      const client = await mount()
      const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
      await userEvent.click(within(row).getByRole('button', { name: 'Replace Weather key' }))
      client.secret.restart() // the Mac forgets the one-time field
      fireEvent.change(screen.getByTestId('secret-field'), { target: { value: 'fake-second-value' } })
      fireEvent.click(armed(screen.getByTestId('secret-save')))
      const note = await screen.findByTestId('saved-keys-note')
      expect(note.textContent).toMatch(/nothing was saved.*old value is unchanged/)
      expect(screen.queryByTestId('secret-field')).toBeNull()
      expect(screen.getByRole('button', { name: 'Replace Weather key' })).toBeTruthy()
    })

    it('when the old file is gone by then, it does not claim an old value', async () => {
      const client = await mount()
      const rowEl = (await screen.findByText('Weather key')).closest('li') as HTMLElement
      await userEvent.click(within(rowEl).getByRole('button', { name: 'Replace Weather key' }))
      const [only] = await client.secret.list()
      if (!only) throw new Error('no row')
      await client.secret.remove(only) // deleted from another device meanwhile
      client.secret.restart()
      fireEvent.change(screen.getByTestId('secret-field'), { target: { value: 'fake-second-value' } })
      fireEvent.click(armed(screen.getByTestId('secret-save')))
      const note = await screen.findByTestId('saved-keys-note')
      expect(note.textContent).toMatch(/nothing was saved/i)
    })

    it('a refusal that leaves the field open (unreadable entry) keeps the field and does not close it', async () => {
      const client = await mount()
      const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
      await userEvent.click(within(row).getByRole('button', { name: 'Replace Weather key' }))
      client.secret.next('unreadable')
      fireEvent.change(screen.getByTestId('secret-field'), { target: { value: 'fake-second-value' } })
      fireEvent.click(armed(screen.getByTestId('secret-save')))
      expect((await screen.findByTestId('secret-error')).textContent).toBe("Your entry couldn't be read. Try again.")
      expect(screen.getByTestId('secret-field')).toBeTruthy()
    })
  })
})

// Settings say plainly what happened: why a page is locked, that a save is waiting or failed, and that a list is not known.
describe('settings plain states', () => {
  beforeEach(() => {
    resetAgentDraft()
    localStorage.clear()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL) => Response.json(String(url).includes('/api/devices') ? [] : statusOf())),
    )
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  describe('Notifications: a save that waits or fails', () => {
    const control: Record<string, () => HTMLElement> = {
      'Chat notifications': () => screen.getByRole('switch', { name: 'Chat notifications' }),
      'Quiet hours': () => screen.getByRole('switch', { name: 'Quiet hours' }),
      'Show message text': () => screen.getByRole('switch', { name: /Show message text/ }),
      'Show thread names': () => screen.getByLabelText('Show thread names'),
    }
    const change = (el: HTMLElement) =>
      el.tagName === 'SELECT' ? fireEvent.change(el, { target: { value: 'all' } }) : fireEvent.click(el)

    it.each(Object.keys(control))('%s: a failed save is red and says to try again', async (name) => {
      const client = setup()
      renderWith(<NotificationsSection readOnly={false} />, client)
      client.failNextPatchWith('bad_frame', 'Could not save')
      change(control[name]!())
      const note = await screen.findByRole('alert')
      expect(note.textContent).toBe("Couldn't save. Try again.")
    })

    describe('Show thread names: another choice while one is being saved', () => {
      const start = () => {
        const client = setup()
        const saves: Array<PromiseWithResolvers<void>> = []
        const patch = vi.spyOn(client, 'patchConfig').mockImplementation(() => {
          saves.push(Promise.withResolvers<void>())
          return saves.at(-1)!.promise
        })
        renderWith(<NotificationsSection readOnly={false} />, client)
        const el = control['Show thread names']!() as HTMLSelectElement
        const sent = () =>
          patch.mock.calls.map(([p]) => (p.notifications as { show_thread_names: string }).show_thread_names)
        const settle = (i: number, error?: Error) =>
          act(async () => (error ? saves[i]!.reject(error) : saves[i]!.resolve()))
        const choose = (value: string) => fireEvent.change(el, { target: { value } })
        return { client, el, sent, settle, choose }
      }

      it('goes back to the saved choice, with the reason, when the last save fails, and can be tried again', async () => {
        const { el, sent, settle, choose } = start()
        choose('all')
        choose('none')
        await settle(0)
        await settle(1, new TalosClientError('bad_frame', 'Could not save'))
        expect(sent()).toHaveLength(2)
        expect(el.value).toBe('fixed_only')
        expect(screen.getByRole('alert').textContent).toBe("Couldn't save. Try again.")
        choose('none')
        expect(sent()).toEqual(['all', 'none', 'none'])
      })
    })
  })

  describe('Share from other apps: the links did not load', () => {
    const token = {
      id: 'sh_01JBF3V7Q8K2M4N6P8R0S2T43K',
      label: 'Example link',
      device_id: 'd_abcdefghijklmnopqrst',
      scopes: ['text'],
      created_at: '2026-10-28T15:00:00.000Z',
      last_used_at: null,
      last_used_net: null,
      revoked_at: null,
    }
    function panel(list: unknown[], nativeScope: unknown = {}) {
      const server = { down: true, list, asked: 0, wait: Promise.resolve() }
      const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'DELETE') return new Response(null, { status: 204 })
        server.asked++
        await server.wait
        return server.down ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json(server.list)
      })
      render(
        <ClientProvider client={createFakeClient()}>
          <ShareTokensPanel
            http={createHttp(fetchFn as unknown as typeof fetch)}
            currentDeviceId={token.device_id}
            nativeScope={nativeScope}
          />
        </ClientProvider>,
      )
      return server
    }

    it('a list that cannot be read again after a revoke is unknown, not the old one and not empty', async () => {
      const server = panel([token])
      await screen.findByRole('button', { name: 'Retry' })
      server.down = false
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
      const revoke = await screen.findByRole('button', { name: 'Revoke Example link' })
      server.down = true
      await userEvent.click(revoke)
      expect((await screen.findByRole('alert')).textContent).toBe("Couldn't load your share links.")
      expect(screen.queryByText('Example link')).toBeNull()
      expect(screen.queryByText('No share links yet.')).toBeNull()
    })

    it('the share sheet switch waits for a known list: a second link is never made by guess', async () => {
      panel([], {
        Capacitor: {
          isNativePlatform: () => true,
          getPlatform: () => 'ios',
          Plugins: { TalosShare: { setToken: async () => {}, clearToken: async () => {} } },
        },
      })
      await screen.findByRole('button', { name: 'Retry' })
      const sheet = screen.getByRole('switch', { name: /iPhone share sheet/i }) as HTMLButtonElement
      expect(sheet.disabled).toBe(true)
    })
  })
})
