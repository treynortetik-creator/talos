import { SECRET_CARD_FEATURE, SECRET_WORDING } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { MediaRetentionSection } from '../../src/features/settings/MediaRetentionSection.tsx'
import { MemoryFoldersSection } from '../../src/features/settings/MemoryFoldersSection.tsx'
import { SavedKeysSection } from '../../src/features/settings/SavedKeysSection.tsx'
import { ShareTokensPanel } from '../../src/features/share/index.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { createHttp } from '../../src/lib/http.ts'
import { toMemoryFolders } from '../../src/lib/socketMemoryFolders.ts'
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

const journal = { name: 'journal', notes: 2 }
const folders = [{ name: 'notes', notes: 1 }, journal]
describe('memory folder picker', () => {
  it('does not save over a folder another tab saved: it shows the newer choice and asks to review', async () => {
    const client = setup()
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
    it.each([
      ['a path for a name', { ...ok, folders: [{ name: '../x', notes: 1 }] }],
      ['a parent for a name', { ...ok, chosen: ['..'] }],
    ])('%s is refused', (_why, f) => {
      expect(() => toMemoryFolders(f as Record<string, unknown>)).toThrow(TalosClientError)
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
    it('Replace opens the same hidden field; Save writes the new value and the list stays', async () => {
      const client = await mount()
      const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
      expect(document.body.textContent).not.toContain('fake-first-value')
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
