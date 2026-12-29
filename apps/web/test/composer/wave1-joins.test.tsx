import { afterEach, expect, it } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { OPENS_KEY } from '../../src/features/palette/opensKey.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

afterEach(() => {
  localStorage.clear()
})

it('sign-out clears local searches and palette history', async () => {
  localStorage.setItem('talos.phone-search.tab', 'files')
  localStorage.setItem('talos.phone-search.who', 'someone')
  localStorage.setItem(OPENS_KEY, '{}')

  await clearLocalData(createMemoryStorage())
  expect(localStorage.getItem('talos.phone-search.tab')).toBeNull()
  expect(localStorage.getItem('talos.phone-search.who')).toBeNull()
  expect(localStorage.getItem(OPENS_KEY)).toBeNull()
})
