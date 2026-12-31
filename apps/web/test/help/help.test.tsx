import type { MacUpdateBeatT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, saveDraft, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { HelpScreen } from '../../src/features/help/HelpScreen.tsx'
import { HELP_PATH } from '../../src/features/help/path.ts'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

// Ask on the Help page must never cost the owner an unsent draft. It is driven from the real button, through the real
// router, into the real composer with a draft already stored for the default thread.
describe('ask draft', () => {
  beforeEach(() => {
    useComposerStore.setState({ prefill: {} })
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('fetch', async () => Response.json(statusOf()))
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

describe('Mac updates', () => {
  beforeEach(() => {
    localStorage.clear()
    useComposerStore.setState({ prefill: {} })
    useSession.setState({ status: 'authed' })
    Element.prototype.scrollIntoView = vi.fn()
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('About asks for the version shown and reports when the agent is back during checks', async () => {
    let mac_update: MacUpdateBeatT = { installed: '1.4.0', state: 'ready', version: '1.5.0' }
    vi.stubGlobal('fetch', async () => Response.json(statusOf({ beat: { mac_update } })))
    const client = setup()
    renderWith(<SettingsScreen />, client, '/settings/about', '/settings/:section')
    const button = await screen.findByRole('button', { name: 'Update Mac' })
    mac_update = { installed: '1.5.0', state: 'updating', version: '1.5.0', agent_ready: true }
    await userEvent.click(button)
    await waitFor(() => expect(client.sent.at(-1)).toMatchObject({ action: 'update_mac', update_version: '1.5.0' }))
    await screen.findByText('Your agent is ready. Finishing the last checks.')
  })
})
