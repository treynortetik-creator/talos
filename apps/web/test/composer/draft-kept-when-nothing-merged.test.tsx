// What the owner typed before the stored draft was read is saved also when the read changes nothing in the box: there was no
// draft, or the words already hold it. React does not render again then, so no new save is armed by itself.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, saveDraft } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
const type = (value: string) => fireEvent.change(box(), { target: { value } })
const pass = (ms: number) =>
  act(async () => {
    vi.advanceTimersByTime(ms)
  })

/** A box on `thread` whose stored draft is still being read. */
async function opening(thread: string, stored: string) {
  const inner = createMemoryStorage()
  if (stored) await saveDraft(inner, thread, stored)
  const gate = Promise.withResolvers<void>()
  const writes: unknown[] = []
  const storage: Storage = {
    ...inner,
    get: async (s, k) => {
      await gate.promise
      return inner.get(s, k)
    },
    put: async (s, k, v) => {
      if (k === thread) writes.push(v)
      return inner.put(s, k, v)
    },
  }
  render(
    <StorageProvider storage={storage}>
      <ClientProvider client={setup({})}>
        <Composer threadId={thread} placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
  const read = async () => {
    await act(async () => gate.resolve())
    await act(async () => {})
  }
  return { read, writes, saved: () => loadDraft(inner, thread) }
}

it.each([
  ['the words already hold the draft', 'Notes', 'Notes and more'],
  ['there was no draft', '', 'Hello there'],
])('%s, read inside the 300 ms: the words are saved', async (_name, stored, typed) => {
  const o = await opening('merge-soon', stored)
  type(typed)
  await pass(100)
  await o.read()
  await pass(1000)
  expect(box().value).toBe(typed)
  expect(await o.saved()).toBe(typed)
})

it.each([
  ['the words already hold the draft', 'Notes', 'Notes and more'],
  ['there was no draft', '', 'Hello there'],
])('%s, read after the 300 ms (a slow store): the words are saved', async (_name, stored, typed) => {
  const o = await opening('merge-late', stored)
  type(typed)
  await pass(1000) // the save came due with no draft read yet, so it wrote nothing
  expect(o.writes).toEqual([])
  await o.read()
  await pass(1000)
  expect(box().value).toBe(typed)
  expect(await o.saved()).toBe(typed)
})

it.each([
  ['cut back to the old draft', 'Notes', 'Notes and more', 'Notes'],
  ['emptied', '', 'Hello there', ''],
])(
  'a box %s after such a save is an edit too: the longer words do not come back',
  async (_name, stored, typed, then) => {
    const o = await opening('merge-undo', stored)
    type(typed)
    await o.read()
    await pass(1000)
    expect(await o.saved()).toBe(typed)
    type(then)
    await pass(1000)
    expect(await o.saved()).toBe(then)
  },
)

it('words that do change with the read are written once, merged, never without the draft', async () => {
  const o = await opening('merge-both', 'Old draft')
  type('New words')
  await pass(100)
  await o.read()
  await pass(1000)
  expect(o.writes).toEqual(['Old draft\n\nNew words'])
})
