// Issue 1267: a draft restored after the relay's media window brought back a ready chip for a file the relay had evicted.
// The stored reference carries the time it was stored; past the relay's BUFFER_DAYS it comes back as "attach it again".
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { EXPIRED_NOTE } from '../../src/features/composer/useChipRefs.ts'
import { noteLimits, resetLimits } from '../../src/features/health/limits.ts'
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
  it('8 days old on a 7-day relay comes back as a failed chip, not ready, and its reference goes', async () => {
    noteLimits({ buffer_days: 7 })
    const storage = createMemoryStorage()
    await seed(storage, daysAgo(8))
    mount(storage)
    await waitFor(() => expect(chips()).toHaveLength(1))
    expect(chips()[0]?.getAttribute('data-state')).toBe('error')
    expect(chips()[0]?.textContent).toContain(EXPIRED_NOTE)
    await waitFor(async () => expect(await stored(storage)).toEqual([]))
  })

  it('follows the relay window: 2 days old is gone on a 1-day relay', async () => {
    noteLimits({ buffer_days: 1 })
    const storage = createMemoryStorage()
    await seed(storage, daysAgo(2))
    mount(storage)
    await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('error'))
  })

  it('10 days old stays ready on a 30-day relay', async () => {
    noteLimits({ buffer_days: 30 })
    const storage = createMemoryStorage()
    await seed(storage, daysAgo(10))
    mount(storage)
    await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('ready'))
  })

  it('a 2-day-old file stays ready on a 7-day relay, and its stored time is not renewed', async () => {
    noteLimits({ buffer_days: 7 })
    const storage = createMemoryStorage()
    await seed(storage, daysAgo(2))
    mount(storage)
    await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('ready'))
    await flush()
    expect(await stored(storage)).toEqual([REF])
    expect(await storedAt(storage)).toEqual({ [REF.media_id]: daysAgo(2) })
  })

  it('keeps the file while the relay window can not be read (never drops what may still be there)', async () => {
    const storage = createMemoryStorage()
    await seed(storage, daysAgo(10))
    mount(storage)
    await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('ready'))
    await flush()
    expect(await stored(storage)).toEqual([REF])
    expect(await storedAt(storage)).toEqual({ [REF.media_id]: daysAgo(10) })
  })

  it('a reference stored before the time was kept gets one window from now, not a loss', async () => {
    noteLimits({ buffer_days: 7 })
    const storage = createMemoryStorage()
    await seed(storage, undefined)
    mount(storage)
    await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('ready'))
    await flush()
    expect(await stored(storage)).toEqual([REF])
    expect(await storedAt(storage)).toEqual({ [REF.media_id]: NOW })
  })

  it('a remount with the chip still in memory keeps it ready and keeps its old stored time', async () => {
    noteLimits({ buffer_days: 7 })
    const storage = createMemoryStorage()
    await seed(storage, daysAgo(8))
    useComposerStore
      .getState()
      .setChips('general', [{ key: 'k1', name: 'notes.txt', state: 'ready', ref: REF as never, progress: 1 }])
    mount(storage)
    await flush()
    expect(chips()[0]?.getAttribute('data-state')).toBe('ready')
    expect(chips()[0]?.textContent).not.toContain(EXPIRED_NOTE)
    expect(await stored(storage)).toEqual([REF])
    expect(await storedAt(storage)).toEqual({ [REF.media_id]: daysAgo(8) })
  })

  it('a file attached while the status read is pending does not push the stored list out', async () => {
    let answer: (v: unknown) => void = () => {}
    status.fetchStatus.mockReturnValue(new Promise((r) => (answer = r)))
    const storage = createMemoryStorage()
    await seed(storage, daysAgo(1))
    mount(storage)
    await waitFor(() => expect(chips()).toHaveLength(1)) // shown at once, before the window is known
    const NEW = { ...REF, media_id: 'md_01ARZ3NDEKTSV4RRFFQ69G5FAW', name: 'new.txt' }
    act(() => {
      const cur = useComposerStore.getState().chips.general ?? []
      useComposerStore
        .getState()
        .setChips('general', [...cur, { key: 'k2', name: 'new.txt', state: 'ready', ref: NEW as never, progress: 1 }])
    })
    await act(async () => answer({ limits: { buffer_days: 7 } }))
    await flush()
    expect(chips().map((c) => c.textContent)).toEqual([
      expect.stringContaining('notes.txt'),
      expect.stringContaining('new.txt'),
    ])
    expect(((await stored(storage)) as { name: string }[]).map((r) => r.name)).toEqual(['notes.txt', 'new.txt'])
  })

  it('a window learned late turns the stored file that is past it into "attach it again"', async () => {
    status.fetchStatus.mockResolvedValue({ limits: { buffer_days: 7 } })
    const storage = createMemoryStorage()
    await seed(storage, daysAgo(9))
    mount(storage)
    await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('error'))
    await waitFor(async () => expect(await stored(storage)).toEqual([]))
  })

  it('the stored list keeps the bare reference shape, so an older build still reads it', async () => {
    noteLimits({ buffer_days: 7 })
    const storage = createMemoryStorage()
    await seed(storage, daysAgo(1))
    mount(storage)
    await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('ready'))
    await flush()
    expect(await stored(storage)).toEqual([REF])
  })

  it('a relay that sends no limits is asked once, then its fixed 7 days is remembered', async () => {
    status.fetchStatus.mockResolvedValue({})
    const first = createMemoryStorage()
    await seed(first, daysAgo(1))
    mount(first)
    await waitFor(() => expect(chips()).toHaveLength(1))
    await flush()
    cleanup()
    reset()
    const second = createMemoryStorage()
    await seed(second, daysAgo(1))
    mount(second)
    await waitFor(() => expect(chips()).toHaveLength(1))
    await flush()
    expect(status.fetchStatus).toHaveBeenCalledTimes(1)
  })
})
