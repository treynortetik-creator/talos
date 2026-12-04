// The draft is saved 300 ms after the last keystroke. A reload, a tab close or a swipe-away inside that window must not lose
// the last edit: the page being hidden writes the pending draft at once, through the store's synchronous write (the one that
// also leaves a copy a reload can read, see storage.ts putSync).
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

beforeEach(() => {
  useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement

/** A store that says which writes were synchronous ones: the only kind a page that is going away can finish. */
function spyStorage() {
  const inner = createMemoryStorage()
  const syncPuts: unknown[][] = []
  const storage: Storage = {
    ...inner,
    putSync(store, key, value) {
      syncPuts.push([store, key, value])
      inner.putSync?.(store, key, value)
    },
  }
  return { storage, syncPuts }
}

async function open(storage: Storage, threadId = 'general') {
  const view = render(
    <StorageProvider storage={storage}>
      <ClientProvider client={setup({})}>
        <Composer threadId={threadId} placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
  await act(async () => {}) // the stored draft has been read
  return view
}

describe('the draft when the page goes away inside the 300 ms', () => {
  it('pagehide before 300 ms: the store has the new text, written synchronously', async () => {
    const { storage, syncPuts } = spyStorage()
    await open(storage)
    fireEvent.change(box(), { target: { value: 'the last edit' } })
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(syncPuts).toEqual([['drafts', 'general', 'the last edit']])
    expect(await loadDraft(storage, 'general')).toBe('the last edit')
  })

  it('the page hidden (visibilitychange) does the same, and a pagehide after it writes nothing more', async () => {
    const { storage, syncPuts } = spyStorage()
    await open(storage)
    fireEvent.change(box(), { target: { value: 'typed, then the tab was switched away' } })
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(syncPuts).toHaveLength(1)
    expect(await loadDraft(storage, 'general')).toBe('typed, then the tab was switched away')
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(syncPuts).toHaveLength(1)
    state.mockRestore()
  })

  it('a page that was only made visible again writes nothing', async () => {
    const { storage, syncPuts } = spyStorage()
    await open(storage)
    fireEvent.change(box(), { target: { value: 'edit' } })
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(syncPuts).toHaveLength(0)
    state.mockRestore()
  })

  it("never writes this tab's older text over a newer one saved by another tab", async () => {
    const { storage, syncPuts } = spyStorage()
    await storage.put('drafts', 'general', 'what this tab loaded')
    await open(storage)
    expect(box().value).toBe('what this tab loaded')
    await storage.put('drafts', 'general', 'a newer draft from another tab') // no edit in this tab
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(syncPuts).toHaveLength(0)
    expect(await loadDraft(storage, 'general')).toBe('a newer draft from another tab')
  })

  it('the timer afterwards does not write the old text again', async () => {
    const { storage } = spyStorage()
    await open(storage)
    fireEvent.change(box(), { target: { value: 'flushed' } })
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    await storage.put('drafts', 'general', 'newer, from another tab, after the flush')
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    expect(await loadDraft(storage, 'general')).toBe('newer, from another tab, after the flush')
  })
})
