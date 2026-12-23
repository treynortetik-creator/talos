// The places where the parts of this wave meet: sign-out, the message box, the thread's header and Settings.
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { useBellStore } from '../../src/features/bell/store.ts'
import { forgetChat } from '../../src/features/bugreport/fromChat.ts'
import { resetComposer } from '../../src/features/composer/composerStore.ts'
import { OPENS_KEY } from '../../src/features/palette/opensKey.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

vi.mock('../../src/features/bugreport/fromChat.ts', async (original) => ({
  ...(await original<typeof import('../../src/features/bugreport/fromChat.ts')>()),
  forgetChat: vi.fn(),
}))

beforeEach(() => {
  localStorage.clear()
  resetComposer()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('where the parts meet', () => {
  it('sign-out still runs every reset the parts added', async () => {
    localStorage.setItem('talos.phone-search.tab', 'files')
    localStorage.setItem('talos.phone-search.who', 'someone')
    localStorage.setItem(OPENS_KEY, '{}')
    useBellStore.setState({ open: 'side' })
    await clearLocalData(createMemoryStorage())
    expect(localStorage.getItem('talos.phone-search.tab')).toBeNull()
    expect(localStorage.getItem('talos.phone-search.who')).toBeNull()
    expect(localStorage.getItem(OPENS_KEY)).toBeNull()
    expect(useBellStore.getState().open).toBeNull()
    expect(forgetChat).toHaveBeenCalled()
  })
})
