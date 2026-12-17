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

// Words typed while the clear is still reading are not what the clear saw: they are never marked saved on its account.
it('words typed while the read is pending are written when the tab hides, over the other tab draft', async () => {
  const { base } = await boxWithSavedDraft(400)
  await base.put('drafts', 'general', 'other tab draft')
  pressSend()
  await advance(250)
  typeInBox('new words')
  await advance(200)
  hideTab()
  await advance(100)
  expect(await base.get('drafts', 'general')).toBe('new words')
})
