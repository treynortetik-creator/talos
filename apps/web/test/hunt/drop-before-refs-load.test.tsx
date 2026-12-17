// A file dropped into a thread before its stored attachment list has loaded wipes the stored attachment.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { removeChip, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })
beforeEach(reset)
afterEach(cleanup)
const ui = (client: ReturnType<typeof setup>, storage: Storage) => (
  <StorageProvider storage={storage}>
    <ClientProvider client={client}>
      <Composer threadId="general" placeholder="Message" />
    </ClientProvider>
  </StorageProvider>
)
const chips = () => screen.queryAllByTestId('chip')

it('keeps a saved ready attachment when a screenshot is dropped in as the page opens', async () => {
  const storage = createMemoryStorage()
  // Before the reload: notes.txt attached and ready.
  const v = render(ui(setup({}), storage))
  await act(async () => {})
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'See attached' } })
  act(() =>
    useComposerStore.getState().dropFiles('general', [new File(['notes'], 'notes.txt', { type: 'text/plain' })]),
  )
  await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('ready'))
  v.unmount()
  reset()
  // Reload; the Mac app drops a screenshot into the thread (capture_drop) as it opens.
  useComposerStore
    .getState()
    .dropFiles('general', [new File(['png'], 'Screenshot.png', { type: 'image/png' })], { focus: true })
  render(ui(setup({}), storage))
  await waitFor(() => expect(chips().length).toBeGreaterThan(0))
  await waitFor(() => expect(chips().every((c) => c.getAttribute('data-state') === 'ready')).toBe(true))
  await act(async () => {})
  const names = chips().map((c) => c.textContent ?? '')
  expect(names.some((n) => n.includes('Screenshot.png'))).toBe(true)
  expect(names.some((n) => n.includes('notes.txt'))).toBe(true) // fails: the stored attachment is gone
  const stored = (await storage.get<{ name: string }[]>('drafts', 'refs:general')) ?? []
  expect(stored.map((r) => r.name)).toContain('notes.txt')
})

it('does not show a stored attachment twice when the chip in memory holds the same ref with its keys in another order', async () => {
  const storage = createMemoryStorage()
  const ref = {
    media_id: 'md_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    kind: 'file',
    role: 'attachment',
    mime: 'text/plain',
    name: 'notes.txt',
    size: 5,
    sha256: 'a'.repeat(64),
  }
  await storage.put('drafts', 'refs:general', [ref])
  const reordered = Object.fromEntries(Object.entries(ref).reverse())
  useComposerStore.getState().setChips('general', [
    // biome-ignore lint/suspicious/noExplicitAny: a ref rebuilt in another key order
    { key: 'k1', name: 'notes.txt', state: 'ready', ref: reordered as any, progress: 1 },
  ])
  render(ui(setup({}), storage))
  await act(async () => {})
  await act(async () => {})
  expect(
    chips()
      .map((c) => c.textContent ?? '')
      .filter((n) => n.includes('notes.txt')),
  ).toHaveLength(1)
})

// A file sent or removed while the stored list is still being read must not come back when the read ends.
const REF_X = {
  media_id: 'md_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  kind: 'file',
  role: 'attachment',
  mime: 'text/plain',
  name: 'x.txt',
  size: 5,
  sha256: 'a'.repeat(64),
}
const inMemory = [
  // biome-ignore lint/suspicious/noExplicitAny: a plain ref
  { key: 'kx', name: 'x.txt', state: 'ready' as const, ref: REF_X as any, progress: 1 },
  { key: 'ke', name: 'e.txt', state: 'error' as const, note: 'failed' },
]
const heldStorage = async () => {
  const storage = createMemoryStorage()
  await storage.put('drafts', 'refs:general', [REF_X])
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => (release = r))
  const get = storage.get.bind(storage)
  const held: Storage = {
    ...storage,
    get: (async (...a: Parameters<Storage['get']>) => {
      await gate
      return get(...a)
    }) as Storage['get'],
  }
  return { storage: held, base: storage, release }
}

it.each([
  ['sent', () => useComposerStore.getState().setChips('general', [inMemory[1] as never])],
  ['removed', () => removeChip('general', 'kx')],
])('a file %s while the stored list is being read does not come back', async (_n, leave) => {
  const { storage, base, release } = await heldStorage()
  useComposerStore.getState().setChips('general', inMemory as never)
  const v = render(ui(setup({}), storage))
  await act(async () => {})
  act(() => leave())
  await act(async () => release())
  await act(async () => {})
  await act(async () => {})
  const names = chips().map((c) => c.textContent ?? '')
  expect(names.some((n) => n.includes('x.txt'))).toBe(false)
  expect(names.some((n) => n.includes('e.txt'))).toBe(true)
  // storage no longer lists it either: a reload (memory cleared, new mount) does not bring it back
  const stored = (await base.get<{ media_id: string }[]>('drafts', 'refs:general')) ?? []
  expect(stored.map((r) => r.media_id)).not.toContain(REF_X.media_id)
  v.unmount()
  reset()
  render(ui(setup({}), base))
  await act(async () => {})
  await act(async () => {})
  expect(chips().some((c) => (c.textContent ?? '').includes('x.txt'))).toBe(false)
})
