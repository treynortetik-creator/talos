import { afterEach, describe, expect, it } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { loadEditDraft, resetEditDraftsForTests, saveEditDraft } from '../../src/features/cards/editDrafts.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

afterEach(() => resetEditDraftsForTests())

describe('unsent card edit at session end', () => {
  it('is forgotten when local data is cleared (sign-out, revoke, 401)', async () => {
    saveEditDraft('card-1', { fields: {}, body: 'half-typed words' })
    expect(loadEditDraft('card-1')).toBeDefined()
    await clearLocalData(createMemoryStorage())
    expect(loadEditDraft('card-1')).toBeUndefined()
  })

  it('is forgotten when local data is cleared keeping unsent messages', async () => {
    saveEditDraft('card-2', { fields: {}, body: 'more words' })
    await clearLocalData(createMemoryStorage(), { keepUnsent: true })
    expect(loadEditDraft('card-2')).toBeUndefined()
  })
})
