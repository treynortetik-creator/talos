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

// The post-send clear settles the box's edits once it has deleted; it must not leave the box dirty for a later hide to flush.
it('a clear that deletes after a slow read leaves the box saved, so a hide does not wipe a draft another window saves next', async () => {
  const { base } = await boxWithSavedDraft(400)
  pressSend()
  await advance(500)
  expect(draftUnsaved('general')).toBe(false)
  await base.put('drafts', 'general', 'Z')
  hideTab()
  await advance(100)
  expect(await base.get('drafts', 'general')).toBe('Z')
})
