// Sending clears only the draft this box last saw: a newer draft saved by another tab of the same thread stays.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { draftUnsaved, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

beforeEach(() => {
  useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const tick = (ms: number) => act(async () => void vi.advanceTimersByTime(ms))

const hide = () => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  document.dispatchEvent(new Event('visibilitychange'))
}
afterEach(() => Reflect.deleteProperty(document, 'visibilityState'))

const mount = (storage: ReturnType<typeof createMemoryStorage>) =>
  render(
    <StorageProvider storage={storage}>
      <ClientProvider client={setup({})}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )

async function sendWithNewerDraftElsewhere(storage: ReturnType<typeof createMemoryStorage>) {
  mount(storage)
  await act(async () => {})
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'first message' } })
  await tick(400)
  await storage.put('drafts', 'general', 'different unsent draft')
}

it('hiding this tab in the same instant as Send, before the stored draft is read, still keeps the other tab draft', async () => {
  const storage = createMemoryStorage()
  await sendWithNewerDraftElsewhere(storage)
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  act(hide)
  await act(async () => {})
  await tick(500)
  expect(await storage.get('drafts', 'general')).toBe('different unsent draft')
})

it('a failed delete after Send leaves the box unsaved, and the 300 ms save retries it until the draft is gone', async () => {
  const storage = createMemoryStorage()
  mount(storage)
  await act(async () => {})
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'first message' } })
  await tick(400)
  // only the draft's own delete fails: the chip list's entry (same store) is deleted by another hook and must not take the failure
  const realDel = storage.del.bind(storage)
  let failed = false
  vi.spyOn(storage, 'del').mockImplementation(async (store, key) => {
    if (key === 'general' && !failed) {
      failed = true
      throw new Error('disk full')
    }
    return realDel(store, key)
  })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await act(async () => {})
  expect(draftUnsaved('general')).toBe(true)
  expect(await storage.get('drafts', 'general')).toBe('first message')
  await tick(500)
  expect(draftUnsaved('general')).toBe(false)
  expect(await storage.get('drafts', 'general')).toBeFalsy()
})

// Same failed read, but Send comes within 300 ms of the last keystroke: the box's own save timer is still pending and would
// delete the draft another tab saved, so a failed read must hold the empty-box write too (#2008).
it('a failed read after a Send made within 300 ms of typing does not let the save timer delete the other tab draft', async () => {
  const storage = createMemoryStorage()
  mount(storage)
  await act(async () => {})
  await storage.put('drafts', 'general', 'different unsent draft') // another tab's draft
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'first message' } })
  await tick(50)
  vi.spyOn(storage, 'get').mockRejectedValue(new Error('read failed'))
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await act(async () => {})
  await tick(500)
  vi.restoreAllMocks()
  expect(await storage.get('drafts', 'general')).toBe('different unsent draft')
})
