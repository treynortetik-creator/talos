// Sending clears only the draft this box last saw: a newer draft saved by another tab of the same thread stays.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { draftUnsaved, loadDraft, useComposerStore } from '../../src/features/composer/composerStore.ts'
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

it('sending from an older tab keeps a newer draft another tab saved', async () => {
  const storage = createMemoryStorage()
  const client = setup({})
  render(
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
  await act(async () => {})
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'first message' } })
  await tick(400)
  expect(await loadDraft(storage, 'general')).toBe('first message')
  // another tab replaces the saved draft
  await storage.put('drafts', 'general', 'different unsent draft')
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await act(async () => {}) // the storage read of the send answers well inside the 300 ms save timer
  await tick(500)
  expect(await loadDraft(storage, 'general')).toBe('different unsent draft')
})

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
  const del = vi.spyOn(storage, 'del').mockImplementation(async (store, key) => {
    if (key === 'general' && !failed) {
      failed = true
      throw new Error('disk full')
    }
    return realDel(store, key)
  })
  const draftDels = () => del.mock.calls.filter((c) => c[0] === 'drafts' && c[1] === 'general').length // the chip list's own entry is deleted too
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await act(async () => {})
  expect(draftDels()).toBe(1)
  expect(draftUnsaved('general')).toBe(true)
  expect(await storage.get('drafts', 'general')).toBe('first message')
  await tick(500)
  expect(draftDels()).toBe(2)
  expect(draftUnsaved('general')).toBe(false)
  expect(await storage.get('drafts', 'general')).toBeFalsy()
})

// A failed read cannot tell this tab's sent words from another tab's newer ones, so the draft is kept: at worst the sent text
// comes back on reload, rather than another tab's words being erased (R3-1).
it('a failed read of the stored draft after Send keeps the draft', async () => {
  const storage = createMemoryStorage()
  mount(storage)
  await act(async () => {})
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'first message' } })
  await tick(400)
  vi.spyOn(storage, 'get').mockRejectedValue(new Error('read failed'))
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await act(async () => {})
  await tick(500)
  vi.restoreAllMocks()
  expect(await storage.get('drafts', 'general')).toBe('first message')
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
