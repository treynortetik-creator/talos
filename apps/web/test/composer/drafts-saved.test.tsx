import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import {
  loadDraft,
  prefillComposer,
  resetComposer,
  saveDraft,
  useComposerStore,
} from '../../src/features/composer/composerStore.ts'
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
  const tick = (ms: number) => act(async () => void vi.advanceTimersByTime(ms))

  describe('a send that fails soon after Send emptied the draft', () => {
    it('gives the words back, and they are saved again though they equal the old draft', async () => {
      const storage = createMemoryStorage()
      const client = setup({})
      vi.spyOn(client, 'sendMessage').mockRejectedValue(new Error('refused'))
      const view = render(ui(client, storage))
      await act(async () => {})
      fireEvent.change(box(), { target: { value: 'hello words' } })
      await tick(400)
      expect(await loadDraft(storage, 'general')).toBe('hello words')
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await tick(0) // the refusal comes at once, inside the 300 ms
      expect(box().value).toBe('hello words')
      await tick(500)
      act(() => void window.dispatchEvent(new Event('pagehide')))
      view.unmount()
      expect(await loadDraft(storage, 'general')).toBe('hello words')
    })

    it('and the page hidden at once keeps them', async () => {
      const storage = createMemoryStorage()
      const client = setup({})
      vi.spyOn(client, 'sendMessage').mockRejectedValue(new Error('refused'))
      render(ui(client, storage))
      await act(async () => {})
      fireEvent.change(box(), { target: { value: 'hello words' } })
      await tick(400)
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await tick(0)
      act(() => void window.dispatchEvent(new Event('pagehide')))
      expect(await loadDraft(storage, 'general')).toBe('hello words')
    })
  })

  describe('an edit made while an earlier write is still in flight', () => {
    it('stays unsaved after that write ends, so the page-hide flush writes it', async () => {
      const inner = createMemoryStorage()
      let release: () => void = () => {}
      const storage: Storage = {
        ...inner,
        put: (s, k, v) =>
          new Promise<void>((r) => {
            release = () => void inner.put(s, k, v).then(r)
          }),
      }
      render(ui(setup({}), storage))
      await act(async () => {})
      fireEvent.change(box(), { target: { value: 'one' } })
      await tick(300) // the timer's write starts and waits
      fireEvent.change(box(), { target: { value: 'two' } })
      await act(async () => release()) // the write of 'one' ends
      act(() => void window.dispatchEvent(new Event('pagehide')))
      expect(await loadDraft(storage, 'general')).toBe('two')
    })
  })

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

// What the owner typed before the stored draft was read is saved also when the read changes nothing in the box: there was no
// draft, or the words already hold it. React does not render again then, so no new save is armed by itself.
describe('draft kept when nothing merged', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const type = (value: string) => fireEvent.change(box(), { target: { value } })
  const pass = (ms: number) =>
    act(async () => {
      vi.advanceTimersByTime(ms)
    })

  /** A box on `thread` whose stored draft is still being read. */
  async function opening(thread: string, stored: string) {
    const inner = createMemoryStorage()
    if (stored) await saveDraft(inner, thread, stored)
    const gate = Promise.withResolvers<void>()
    const writes: unknown[] = []
    const storage: Storage = {
      ...inner,
      get: async (s, k) => {
        await gate.promise
        return inner.get(s, k)
      },
      put: async (s, k, v) => {
        if (k === thread) writes.push(v)
        return inner.put(s, k, v)
      },
    }
    render(
      <StorageProvider storage={storage}>
        <ClientProvider client={setup({})}>
          <Composer threadId={thread} placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
    const read = async () => {
      await act(async () => gate.resolve())
      await act(async () => {})
    }
    return { read, writes, saved: () => loadDraft(inner, thread) }
  }

  it.each([
    ['the words already hold the draft', 'Notes', 'Notes and more'],
    ['there was no draft', '', 'Hello there'],
  ])('%s, read inside the 300 ms: the words are saved', async (_name, stored, typed) => {
    const o = await opening('merge-soon', stored)
    type(typed)
    await pass(100)
    await o.read()
    await pass(1000)
    expect(box().value).toBe(typed)
    expect(await o.saved()).toBe(typed)
  })

  it.each([
    ['the words already hold the draft', 'Notes', 'Notes and more'],
    ['there was no draft', '', 'Hello there'],
  ])('%s, read after the 300 ms (a slow store): the words are saved', async (_name, stored, typed) => {
    const o = await opening('merge-late', stored)
    type(typed)
    await pass(1000) // the save came due with no draft read yet, so it wrote nothing
    expect(o.writes).toEqual([])
    await o.read()
    await pass(1000)
    expect(box().value).toBe(typed)
    expect(await o.saved()).toBe(typed)
  })

  it.each([
    ['cut back to the old draft', 'Notes', 'Notes and more', 'Notes'],
    ['emptied', '', 'Hello there', ''],
  ])(
    'a box %s after such a save is an edit too: the longer words do not come back',
    async (_name, stored, typed, then) => {
      const o = await opening('merge-undo', stored)
      type(typed)
      await o.read()
      await pass(1000)
      expect(await o.saved()).toBe(typed)
      type(then)
      await pass(1000)
      expect(await o.saved()).toBe(then)
    },
  )

  it('words that do change with the read are written once, merged, never without the draft', async () => {
    const o = await opening('merge-both', 'Old draft')
    type('New words')
    await pass(100)
    await o.read()
    await pass(1000)
    expect(o.writes).toEqual(['Old draft\n\nNew words'])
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
})

// The box's text belongs to one thread: changing threadId without an unmount (as a card route to a card of another
// thread does) neither carries thread A's words into thread B nor saves them under B.
describe('draft thread switch', () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
  type Memory = ReturnType<typeof createMemoryStorage>
  const screenFor = (storage: Memory, client: ReturnType<typeof setup>) => (id: string) => (
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId={id} />
      </ClientProvider>
    </StorageProvider>
  )

  describe('composer draft across a thread change', () => {
    it.each(['alp', ''])(
      'keeps the whole draft when typing after %j and switching in the same tick',
      async (prefix) => {
        const storage = createMemoryStorage()
        const client = setup({})
        const ui = (id: string) => (
          <StorageProvider storage={storage}>
            <ClientProvider client={client}>
              <Composer key={id} threadId={id} />
            </ClientProvider>
          </StorageProvider>
        )
        const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
        const { rerender } = render(ui('thread-a'))
        await act(async () => {})
        if (prefix) fireEvent.change(box(), { target: { value: prefix } })
        act(() => {
          box().value = 'alpha beta gamma delta'
          fireEvent.input(box())
          rerender(ui('thread-b')) // ThreadScreen keys the view by thread, unmounting the old box
        })
        expect(await loadDraft(storage, 'thread-a')).toBe('alpha beta gamma delta')
        expect(box().value).toBe('')
        await act(async () => rerender(ui('thread-a')))
        expect(box().value).toBe('alpha beta gamma delta')
      },
    )

    it.each(['b was here', ''])('shows the new thread its own draft (%j), and never saves A under B', async (own) => {
      const storage = createMemoryStorage()
      if (own) await saveDraft(storage, 'thread-b', own)
      const client = setup({})
      const ui = screenFor(storage, client)
      const { rerender } = render(ui('thread-a'))
      await pause(20)
      await userEvent.type(screen.getByLabelText('Message'), 'for a only')
      rerender(ui('thread-b')) // same component, new thread, well inside the 300 ms debounce
      await pause(20)
      expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe(own)
      await pause(400) // past the debounce
      expect(await loadDraft(storage, 'thread-b')).toBe(own)
      expect(await loadDraft(storage, 'thread-a')).toBe('for a only')
    })

    it("A to B to A before B is read: a prefill for A waits for A's draft, then lands after it", async () => {
      const storage = createMemoryStorage()
      await saveDraft(storage, 'thread-a', 'a draft')
      const client = setup({})
      const ui = screenFor(storage, client)
      const { rerender } = render(ui('thread-a'))
      await pause(30)
      rerender(ui('thread-b'))
      prefillComposer('thread-a', 'asked', 'append')
      rerender(ui('thread-a')) // back, with B's read still pending
      await pause(50)
      expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('a draft\n\nasked')
    })
  })

  it('keeps a refused send in its originating thread across a card route change', async () => {
    const storage = createMemoryStorage()
    const client = setup({})
    const pending = Promise.withResolvers<never>()
    client.sendMessage = () => pending.promise
    const ui = screenFor(storage, client)
    const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
    const v = render(ui('thread-a'))
    await userEvent.type(box(), 'only for A')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    v.rerender(ui('thread-b'))
    await userEvent.type(box(), 'only for B')
    await act(async () => pending.reject(new Error('queue write refused')))
    expect(box().value).toBe('only for B')
  })
})

// Words typed before the stored draft has been read are added to that draft, not put in its place.
describe('draft typed before load', () => {
  afterEach(cleanup)

  it('keeps the saved draft when the owner typed before it loaded', async () => {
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
    fireEvent.change(box, { target: { value: 'Also check tomorrow' } })
    await act(async () => gate.resolve())
    await act(async () => {})
    expect(box.value).toContain('Unsent meeting notes')
    expect(box.value).toContain('Also check tomorrow')
    expect(await loadDraft(inner, 'general')).toContain('Unsent meeting notes')
  })
})

describe('draft whitespace before load', () => {
  afterEach(cleanup)
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
  it('a newline typed before the stored draft loads does not replace the draft', async () => {
    const base = createMemoryStorage()
    await saveDraft(base, 'general', 'my long draft')
    // a draft read that takes 50 ms (cold IndexedDB)
    const storage = {
      ...base,
      get: async <T,>(s: string, k: string) => {
        await pause(t(50))
        return base.get<T>(s as never, k)
      },
    } as typeof base
    render(
      <StorageProvider storage={storage}>
        <ClientProvider client={setup({})}>
          <Composer threadId="general" placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '\n' } })
    await act(async () => {
      await pause(t(500))
    })
    expect(box.value).toContain('my long draft')
    expect(await loadDraft(base, 'general')).toContain('my long draft')
  })
})

// #726 R1-2: words typed before the stored draft was read, then the box is left: if saving them fails, they are not lost silently.
describe('early draft save fails', () => {
  afterEach(cleanup)

  it('puts the typed words back with a note when the save after leaving fails, and raises no unhandled rejection', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => unhandled.push(e)
    process.on('unhandledRejection', onUnhandled)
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
    await act(async () => new Promise((r) => setTimeout(r, 50)))
    process.off('unhandledRejection', onUnhandled)
    expect(unhandled).toEqual([])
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
    await act(async () => new Promise((r) => setTimeout(r, 50)))
    expect(useComposerStore.getState().sendFailure.general).toBeUndefined()
  })
})
