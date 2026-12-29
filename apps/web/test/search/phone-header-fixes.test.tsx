// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { noteChat, reportFromChat } from '../../src/features/bugreport/fromChat.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

vi.mock('../../src/features/bugreport/store.ts', async (o) => ({ ...(await o<object>()), openBugReport: vi.fn() }))

it('after sign-out, "Report a bug" no longer goes to the last chat', async () => {
  noteChat('/t/general')
  await clearLocalData(createMemoryStorage())
  const to = vi.fn()
  await reportFromChat(to)
  expect(to).not.toHaveBeenCalled()
})
