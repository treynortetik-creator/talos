import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, saveDraft } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
it('a newline typed before the stored draft loads does not replace the draft', async () => {
  const base = createMemoryStorage()
  await saveDraft(base, 'general', 'my long draft')
  // a draft read that takes 50 ms (cold IndexedDB)
  const storage = {
    ...base,
    get: async <T,>(s: string, k: string) => {
      await pause(t(50))
      return base.get<T>(s as never, k)
    },
  } as typeof base
  render(
    <StorageProvider storage={storage}>
      <ClientProvider client={setup({})}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  fireEvent.change(box, { target: { value: '\n' } })
  await act(async () => {
    await pause(t(500))
  })
  expect(box.value).toContain('my long draft')
  expect(await loadDraft(base, 'general')).toContain('my long draft')
})
