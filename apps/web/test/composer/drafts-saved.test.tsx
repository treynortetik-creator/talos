import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, resetComposer, saveDraft, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(() => resetComposer()) // the store is one for the file: a draft one case could not save is not the next one's

// The page-hide flush and the save timer write when the box holds words the store does not: an edit since the last successful
// write or delete. They never compare the text with an older one.
describe('draft dirty', () => {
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
  const ui = (client: ReturnType<typeof setup>, storage: Storage) => (
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>
  )

  it('keeps typing when the owner leaves before the opening draft read completes', async () => {
    const inner = createMemoryStorage()
    const gate = Promise.withResolvers<void>()
    const storage: Storage = {
      ...inner,
      async get<T>(s: Parameters<Storage['get']>[0], k: string) {
        if (s === 'drafts' && k === 'general') await gate.promise
        return inner.get<T>(s, k)
      },
    }
    const client = setup({})
    const first = render(ui(client, storage))
    await act(async () => {})
    fireEvent.change(box(), { target: { value: 'keep my draft' } })
    first.unmount()
    await act(async () => gate.resolve())
    render(ui(client, storage))
    await act(async () => {})
    expect(box().value).toBe('keep my draft')
  })
})

// The draft is saved 300 ms after the last keystroke. A reload, a tab close or a swipe-away inside that window must not lose
// the last edit: the page being hidden writes the pending draft at once, through the store's synchronous write (the one that
// also leaves a copy a reload can read, see storage.ts putSync).
describe('draft pagehide', () => {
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
  })
})

// The box's text belongs to one thread: changing threadId without an unmount (as a card route to a card of another
// thread does) neither carries thread A's words into thread B nor saves them under B.
describe('draft thread switch', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })
  type Memory = ReturnType<typeof createMemoryStorage>
  const screenFor = (storage: Memory, client: ReturnType<typeof setup>) => (id: string) => (
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId={id} />
      </ClientProvider>
    </StorageProvider>
  )

  describe('composer draft across a thread change', () => {
    it.each(['b was here', ''])('shows the new thread its own draft (%j), and never saves A under B', async (own) => {
      const storage = createMemoryStorage()
      if (own) await saveDraft(storage, 'thread-b', own)
      const client = setup({})
      const ui = screenFor(storage, client)
      const { rerender } = render(ui('thread-a'))
      await act(async () => {})
      fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'for a only' } })
      rerender(ui('thread-b')) // same component, new thread, well inside the 300 ms debounce
      await act(async () => {})
      expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe(own)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400)
      }) // past the debounce
      expect(await loadDraft(storage, 'thread-b')).toBe(own)
      expect(await loadDraft(storage, 'thread-a')).toBe('for a only')
    })
  })
})

// Words typed before the stored draft has been read are added to that draft, not put in its place.
describe('draft typed before load', () => {
  afterEach(cleanup)

  it.each(['Also check tomorrow', '\n'])('keeps the saved draft when %j is typed before load', async (value) => {
    const inner = createMemoryStorage()
    await saveDraft(inner, 'general', 'Unsent meeting notes')
    const gate = Promise.withResolvers<void>()
    const storage: Storage = {
      ...inner,
      get: async (s, k) => {
        await gate.promise
        return inner.get(s, k)
      },
    }
    render(
      <StorageProvider storage={storage}>
        <ClientProvider client={setup({})}>
          <Composer threadId="general" placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value } })
    await act(async () => gate.resolve())
    await act(async () => {})
    expect(box.value).toContain('Unsent meeting notes')
    expect(box.value).toContain(value)
    fireEvent(window, new Event('pagehide'))
    expect(await loadDraft(inner, 'general')).toContain('Unsent meeting notes')
  })
})

// #726 R1-2: words typed before the stored draft was read, then the box is left: if saving them fails, they are not lost silently.
describe('early draft save fails', () => {
  afterEach(cleanup)

  it('puts the typed words back when the save after leaving fails', async () => {
    const inner = createMemoryStorage()
    const gate = Promise.withResolvers<void>()
    const storage: Storage = {
      ...inner,
      get: async (s, k) => {
        await gate.promise
        return inner.get(s, k)
      },
      put: async () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
      },
    }
    useComposerStore.setState({ sendFailure: {} })
    const { unmount } = render(
      <StorageProvider storage={storage}>
        <ClientProvider client={setup({})}>
          <Composer threadId="general" placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'typed before the read' } })
    unmount()
    await act(async () => gate.resolve())

    expect(useComposerStore.getState().sendFailure.general?.texts).toEqual(['typed before the read'])
  })

  it('puts nothing back when a sign-out wipes the composer while the failing save is pending', async () => {
    const inner = createMemoryStorage()
    const readGate = Promise.withResolvers<void>()
    const writeGate = Promise.withResolvers<void>()
    const storage: Storage = {
      ...inner,
      get: async (s, k) => {
        await readGate.promise
        return inner.get(s, k)
      },
      put: async () => {
        await writeGate.promise
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
      },
    }
    useComposerStore.setState({ sendFailure: {} })
    const { unmount } = render(
      <StorageProvider storage={storage}>
        <ClientProvider client={setup({})}>
          <Composer threadId="general" placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
    fireEvent.change(screen.getByLabelText('Message') as HTMLTextAreaElement, { target: { value: 'old owner words' } })
    unmount()
    await act(async () => readGate.resolve()) // the save starts: its write is pending
    resetComposer() // a sign-out wipes the composer meanwhile
    await act(async () => writeGate.resolve())

    expect(useComposerStore.getState().sendFailure.general).toBeUndefined()
  })
})
