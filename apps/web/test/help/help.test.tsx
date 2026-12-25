import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LoginPage } from '../../src/features/auth/LoginPage.tsx'
import { useSession } from '../../src/features/auth/session.ts'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, saveDraft, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { HELP_PATH } from '../../src/features/help/content.ts'
import { HelpScreen } from '../../src/features/help/HelpScreen.tsx'
import { macUpdateView } from '../../src/features/help/MacUpdate.tsx'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { LocationProbe, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

// Ask on the Help page must never cost the owner an unsent draft. It is driven from the real button, through the real
// router, into the real composer with a draft already stored for the default thread.
describe('ask draft', () => {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

  beforeEach(() => {
    useComposerStore.setState({ prefill: {} })
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(statusOf())),
    )
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const DEFAULT_THREAD = setup().store.getState().config?.default_thread ?? 'general'

  function openHelp(storage: Storage) {
    const client = setup()
    render(
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={[HELP_PATH]}>
            <Routes>
              <Route path={HELP_PATH} element={<HelpScreen />} />
              <Route path="/t/:thread" element={<Composer threadId={DEFAULT_THREAD} placeholder="Message Talos" />} />
            </Routes>
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
  }

  describe('Ask on the Help page and an unsent draft', () => {
    it('keeps the draft in the box and in storage, and puts the question under it', async () => {
      const storage = createMemoryStorage()
      await saveDraft(storage, DEFAULT_THREAD, 'half a sentence to Jordan')
      openHelp(storage)
      await userEvent.type(await screen.findByRole('searchbox', { name: 'Search Help' }), 'quiet hours')
      await userEvent.click(screen.getByTestId('help-ask'))
      const box = (await screen.findByLabelText('Message')) as HTMLTextAreaElement
      await waitFor(() => expect(box.value).toContain('I need help with Talos. quiet hours'))
      expect(box.value).toContain('half a sentence to Jordan')
      expect(box.value.indexOf('half a sentence')).toBeLessThan(box.value.indexOf('I need help'))
      // the debounced save must not overwrite the stored draft with only the question
      await waitFor(async () => expect(await loadDraft(storage, DEFAULT_THREAD)).toContain('I need help with Talos.'))
      expect(await loadDraft(storage, DEFAULT_THREAD)).toContain('half a sentence to Jordan')
    })
  })
})

// Talos Help as the real components render it: the search, the Ask button, the About build lines in each state, the Settings
// row that opens it, and the Mac shell's navigate message landing on it. The fake client is the app's own in-memory client.
describe('help screen', () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  function stubStatus(answer: () => Promise<Response>) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/status')) return answer()
      return json({})
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  function open(path = HELP_PATH) {
    const client = setup()
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path={HELP_PATH} element={<HelpScreen />} />
            <Route path="/settings" element={<SettingsScreen />} />
            <Route path="/settings/:section" element={<SettingsScreen />} />
            <Route path="/t/:thread" element={<p>a thread</p>} />
          </Routes>
          <LocationProbe />
        </MemoryRouter>
      </ClientProvider>,
    )
    return client
  }

  beforeEach(() => {
    localStorage.clear()
    useComposerStore.setState({ prefill: {} })
    useSession.setState({ status: 'authed' })
    Element.prototype.scrollIntoView = vi.fn()
    stubStatus(async () => json(statusOf()))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  describe('Your Mac on the About page (#1672)', () => {
    it('Update Mac asks for exactly the version shown', async () => {
      const mac_update = { installed: '1.4.0', state: 'ready' as const, version: '1.5.0' }
      stubStatus(async () => json(statusOf({ beat: { mac_update } })))
      const client = open('/settings/about')
      await userEvent.click(await screen.findByRole('button', { name: 'Update Mac' }))
      expect(client.sent.at(-1)).toMatchObject({ action: 'update_mac', update_version: '1.5.0' })
    })

    it('says an away Mac is updating only when it had begun, and says when it stays away', () => {
      const see = (state: 'waiting' | 'updating' | 'ready', online: boolean, now: number) =>
        macUpdateView({ mac: { installed: '1.4.0', state, version: '1.5.0' }, online, downSince: 0, askedAt: 0, now })
      expect(see('ready', true, 5_000)).toBe('asking')
      expect(see('waiting', false, 3_600_000)).toBe('away')
      expect(see('updating', false, 60_000)).toBe('updating')
      expect(see('updating', true, 3_600_000)).toBe('updating')
      expect(see('updating', false, 900_000)).toBe('gone')
    })
  })

  describe('the Help page', () => {
    it.each(['quiet hours', 'queit huors'])(
      'a search for "%s" keeps the rows about quiet hours only',
      async (value) => {
        open()
        fireEvent.change(await screen.findByRole('searchbox', { name: 'Search Help' }), { target: { value } })
        const rows = screen.getAllByTestId('help-where-row').map((r) => r.textContent?.toLowerCase() ?? '')
        expect(rows.some((r) => r.includes('quiet hours'))).toBe(true)
        expect(screen.queryByRole('heading', { name: 'Keyboard shortcuts' })).toBeNull()
        expect(screen.getByTestId('help-fix-no-notifications').hasAttribute('open')).toBe(true)
      },
    )

    it('Ask only prefills the box: nothing is sent', async () => {
      const client = open()
      const send = vi.spyOn(client, 'sendMessage')
      await userEvent.click(await screen.findByTestId('help-ask'))
      expect(send).not.toHaveBeenCalled()
    })
  })

  it('before this device is signed in, Help says why Ask cannot work yet', async () => {
    const client = open()
    act(() => client.store.setState({ config: null }))
    expect(await screen.findByTestId('help-ask-waiting')).toBeTruthy()
    expect(screen.queryByTestId('help-ask')).toBeNull()
  })

  describe('the doors that open Help', () => {
    it('Settings, Help & updates, Help', async () => {
      open('/settings/help-updates')
      expect((await screen.findByRole('link', { name: 'Help' })).getAttribute('href')).toBe(HELP_PATH)
    })

    it('the sign-in screen links to Help, for someone locked out', () => {
      render(
        <ClientProvider client={setup()}>
          <MemoryRouter initialEntries={['/login']}>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
            </Routes>
          </MemoryRouter>
        </ClientProvider>,
      )
      expect(screen.getByRole('link', { name: 'Help' }).getAttribute('href')).toBe(HELP_PATH)
    })
  })

  describe('hostile and oversized input', () => {
    it('a search that looks like markup is shown as text and builds no elements', async () => {
      open()
      const evil = '<img src=x onerror=alert(1)><script>boom()</script>'
      fireEvent.change(await screen.findByRole('searchbox', { name: 'Search Help' }), { target: { value: evil } })
      const empty = screen.getByTestId('help-empty')
      expect(empty.textContent).toContain(evil)
      expect(document.querySelector('img[src="x"]')).toBeNull()
      expect(document.querySelector('script')).toBeNull()
    })
  })
})
