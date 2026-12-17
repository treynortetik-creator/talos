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

// This page's own save that lands during the read is not another tab's: the owner's later deliberate clear must still delete.
it('the own save that lands during the read is not taken for another tab: a later empty box is still saved', async () => {
  const { base } = await boxWithSavedDraft(400)
  pressSend()
  await advance(50)
  typeInBox('abc')
  await advance(450) // the save of 'abc' lands at 350 ms, the read answers at 400 ms
  expect(await base.get('drafts', 'general')).toBe('abc')
  typeInBox('')
  await advance(400)
  expect(await base.get('drafts', 'general')).toBeFalsy()
})
