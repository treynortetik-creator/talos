// Issue 1267: a draft restored after the relay's media window brought back a ready chip for a file the relay had evicted.
// The stored reference carries the time it was stored; past the relay's BUFFER_DAYS it comes back as "attach it again".
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { resetLimits } from '../../src/features/health/limits.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const status = vi.hoisted(() => ({ fetchStatus: vi.fn() }))
vi.mock('../../src/features/health/useHealthStatus.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/health/useHealthStatus.ts')>()),
  fetchStatus: status.fetchStatus,
}))

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 17, 12)
const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })
const REF = {
  media_id: 'md_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  kind: 'file',
  role: 'attachment',
  mime: 'text/plain',
  name: 'notes.txt',
  size: 13,
  sha256: 'a'.repeat(64),
}
const mount = (storage: Storage) =>
  render(
    <StorageProvider storage={storage}>
      <ClientProvider client={setup({})}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
const stored = async (storage: Storage) => storage.get<unknown>('drafts', 'refs:general')
const storedAt = async (storage: Storage) => storage.get<unknown>('drafts', 'refs-at:general')
const seed = (storage: Storage, at: number | undefined) =>
  Promise.all([
    storage.put('drafts', 'refs:general', [REF]),
    at === undefined ? Promise.resolve() : storage.put('drafts', 'refs-at:general', { [REF.media_id]: at }),
  ])
const chips = () => screen.queryAllByTestId('chip')
const flush = () => act(async () => {})
const daysAgo = (n: number) => NOW - n * DAY

beforeEach(() => {
  status.fetchStatus.mockReset()
  status.fetchStatus.mockRejectedValue(new Error('offline'))
  reset()
  resetLimits()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  resetLimits()
})

describe('a stored attachment past the relay media window', () => {
  it('keeps the file while the relay window can not be read (never drops what may still be there)', async () => {
    const storage = createMemoryStorage()
    await seed(storage, daysAgo(10))
    mount(storage)
    await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('ready'))
    await flush()
    expect(await stored(storage)).toEqual([REF])
    expect(await storedAt(storage)).toEqual({ [REF.media_id]: daysAgo(10) })
  })

  it('a window learned late turns the stored file that is past it into "attach it again"', async () => {
    status.fetchStatus.mockResolvedValue({ limits: { buffer_days: 7 } })
    const storage = createMemoryStorage()
    await seed(storage, daysAgo(9))
    mount(storage)
    await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('error'))
    await waitFor(async () => expect(await stored(storage)).toEqual([]))
  })
})
