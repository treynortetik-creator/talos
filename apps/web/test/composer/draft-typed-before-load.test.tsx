// Words typed before the stored draft has been read are added to that draft, not put in its place.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, saveDraft } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

it('keeps the saved draft when the owner typed before it loaded', async () => {
  const inner = createMemoryStorage()
  await saveDraft(inner, 'general', 'Unsent meeting notes')
  const gate = Promise.withResolvers<void>()
  const storage: Storage = {
    ...inner,
    get: async (s, k) => {
      await gate.promise
      return inner.get(s, k)
    },
  }
  render(
    <StorageProvider storage={storage}>
      <ClientProvider client={setup({})}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  fireEvent.change(box, { target: { value: 'Also check tomorrow' } })
  await act(async () => gate.resolve())
  await act(async () => {})
  expect(box.value).toContain('Unsent meeting notes')
  expect(box.value).toContain('Also check tomorrow')
  expect(await loadDraft(inner, 'general')).toContain('Unsent meeting notes')
})
