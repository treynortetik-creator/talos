// The page-hide flush and the save timer write when the box holds words the store does not: an edit since the last successful
// write or delete. They never compare the text with an older one.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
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

const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
const ui = (client: ReturnType<typeof setup>, storage: Storage) => (
  <StorageProvider storage={storage}>
    <ClientProvider client={client}>
      <Composer threadId="general" placeholder="Message" />
    </ClientProvider>
  </StorageProvider>
)
const tick = (ms: number) => act(async () => void vi.advanceTimersByTime(ms))

describe('a send that fails soon after Send emptied the draft', () => {
  it('gives the words back, and they are saved again though they equal the old draft', async () => {
    const storage = createMemoryStorage()
    const client = setup({})
    vi.spyOn(client, 'sendMessage').mockRejectedValue(new Error('refused'))
    const view = render(ui(client, storage))
    await act(async () => {})
    fireEvent.change(box(), { target: { value: 'hello words' } })
    await tick(400)
    expect(await loadDraft(storage, 'general')).toBe('hello words')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await tick(0) // the refusal comes at once, inside the 300 ms
    expect(box().value).toBe('hello words')
    await tick(500)
    act(() => void window.dispatchEvent(new Event('pagehide')))
    view.unmount()
    expect(await loadDraft(storage, 'general')).toBe('hello words')
  })

  it('and the page hidden at once keeps them', async () => {
    const storage = createMemoryStorage()
    const client = setup({})
    vi.spyOn(client, 'sendMessage').mockRejectedValue(new Error('refused'))
    render(ui(client, storage))
    await act(async () => {})
    fireEvent.change(box(), { target: { value: 'hello words' } })
    await tick(400)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await tick(0)
    act(() => void window.dispatchEvent(new Event('pagehide')))
    expect(await loadDraft(storage, 'general')).toBe('hello words')
  })
})

describe('an edit made while an earlier write is still in flight', () => {
  it('stays unsaved after that write ends, so the page-hide flush writes it', async () => {
    const inner = createMemoryStorage()
    let release: () => void = () => {}
    const storage: Storage = {
      ...inner,
      put: (s, k, v) =>
        new Promise<void>((r) => {
          release = () => void inner.put(s, k, v).then(r)
        }),
    }
    render(ui(setup({}), storage))
    await act(async () => {})
    fireEvent.change(box(), { target: { value: 'one' } })
    await tick(300) // the timer's write starts and waits
    fireEvent.change(box(), { target: { value: 'two' } })
    await act(async () => release()) // the write of 'one' ends
    act(() => void window.dispatchEvent(new Event('pagehide')))
    expect(await loadDraft(storage, 'general')).toBe('two')
  })
})

it('keeps typing when the owner leaves before the opening draft read completes', async () => {
  const inner = createMemoryStorage()
  const gate = Promise.withResolvers<void>()
  const storage: Storage = {
    ...inner,
    async get<T>(s: Parameters<Storage['get']>[0], k: string) {
      if (s === 'drafts' && k === 'general') await gate.promise
      return inner.get<T>(s, k)
    },
  }
  const client = setup({})
  const first = render(ui(client, storage))
  await act(async () => {})
  fireEvent.change(box(), { target: { value: 'keep my draft' } })
  first.unmount()
  await act(async () => gate.resolve())
  render(ui(client, storage))
  await act(async () => {})
  expect(box().value).toBe('keep my draft')
})
