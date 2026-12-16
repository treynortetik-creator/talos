// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { clearLocalData } from '../src/features/auth/session.ts'
import { loadRecent, saveRecent } from '../src/features/thread-sessions/folders.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'

it('sign-out forgets the Mac folder paths kept as recent-folder chips', async () => {
  saveRecent(['/Users/alex/projects/example'])
  await clearLocalData(createMemoryStorage())
  expect(loadRecent()).toEqual([])
})
