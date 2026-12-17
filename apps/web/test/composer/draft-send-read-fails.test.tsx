// R3-1 (#849 fix check): a send whose read of the stored draft fails keeps that draft. A failed read is not "no draft": deleting
// on it would erase another tab's newer words.
import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadDraft, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { advance, mountBox, pressSend, typeInBox } from './draftSendHelpers.tsx'

beforeEach(() => {
  useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('a send whose draft read fails keeps another tab’s newer draft', async () => {
  const base = createMemoryStorage()
  let failReads = false
  const storage: Storage = {
    ...base,
    get: <T,>(store: Parameters<Storage['get']>[0], key: string) =>
      failReads ? Promise.reject(new Error('read failed')) : base.get<T>(store, key),
  }
  mountBox(storage)
  await act(async () => {})
  typeInBox('first message')
  await advance(400)
  await base.put('drafts', 'general', 'Z other tab') // another tab saved newer words
  failReads = true
  pressSend()
  await advance(500)
  failReads = false
  expect(await loadDraft(base, 'general')).toBe('Z other tab')
})
