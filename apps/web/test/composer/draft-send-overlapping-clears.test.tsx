import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { draftUnsaved } from '../../src/features/composer/composerStore.ts'
import { advance, boxWithSavedDraft, hideTab, pressSend, typeInBox, unhideTab } from './draftSendHelpers.tsx'

beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  unhideTab()
})

// Two Sends close together: the first clear finishing must not lift the guard while the second is still reading.
it('a second Send while the first clear reads: the first finishing does not let a hide wipe a draft saved right after it', async () => {
  const { base } = await boxWithSavedDraft(400)
  pressSend()
  await advance(60)
  typeInBox('second')
  pressSend()
  await advance(350) // 410 ms: the first clear has deleted, the second is still reading
  await base.put('drafts', 'general', 'Z')
  hideTab()
  await advance(100)
  expect(await base.get('drafts', 'general')).toBe('Z')
})
