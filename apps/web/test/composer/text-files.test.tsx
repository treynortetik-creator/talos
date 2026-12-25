import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

// The words of "Send as a text file", kept aside as a LIST of entries (one per file, each with the chip it belongs to and the tab
// that made it) until the file's send is accepted or the owner removes the file. Review round: second file, send in flight,
// remove then leave, a save that fails, text typed during the save, and a second tab.
describe('text file words kept', () => {
  const TAB_KEY = 'talos.composer.tab'
  const L1 = 'a'.repeat(32_001)
  const L2 = 'b'.repeat(32_002)
  const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })
  beforeEach(() => {
    reset()
    sessionStorage.setItem(TAB_KEY, 'tab-a')
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    sessionStorage.removeItem(TAB_KEY)
  })

  const ui = (t: string, client: ReturnType<typeof setup>, storage: Storage) => (
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId={t} placeholder="Message" />
      </ClientProvider>
    </StorageProvider>
  )
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const flush = () => act(async () => {})
  const chipNames = () => screen.queryAllByTestId('chip').map((c) => c.querySelector('span')?.textContent)
  /** Paste the words, press "Send as a text file", and wait until that file is ready and the box is empty. */
  async function asFile(words: string, name: string) {
    fireEvent.change(box(), { target: { value: words } })
    fireEvent.click(screen.getByTestId('send-as-file'))
    await waitFor(() => expect(chipNames()).toContain(name))
    await waitFor(() => expect(box().value).toBe(''))
    await waitFor(() =>
      expect(screen.getAllByTestId('chip').every((c) => c.getAttribute('data-state') === 'ready')).toBe(true),
    )
  }
  const reload = () => reset() // the page's memory goes; the device's storage and this window's id stay
  const entries = async (st: Storage) => ((await st.get('drafts', 'file:general')) ?? []) as { text: string }[]
  const remove = (name: string) => fireEvent.click(screen.getByRole('button', { name: `Remove ${name}` }))

  describe('S2: more than one file', () => {
    it('a second press keeps the first file and adds message-2.txt; a reload brings both back, in order', async () => {
      const st = createMemoryStorage()
      const c = setup({})
      const v = render(ui('general', c, st))
      await flush()
      await asFile(L1, 'message.txt')
      await asFile(L2, 'message-2.txt')
      expect(chipNames()).toEqual(['message.txt', 'message-2.txt'])
      v.unmount()
      reload()
      render(ui('general', c, st))
      await waitFor(() => expect(box().value.length).toBe(L1.length + L2.length + 2))
      expect(box().value).toBe(`${L1}\n\n${L2}`)
    })

    it('Remove brings back its own file only; the other keeps its entry', async () => {
      const st = createMemoryStorage()
      const c = setup({})
      const v = render(ui('general', c, st))
      await flush()
      await asFile(L1, 'message.txt')
      await asFile(L2, 'message-2.txt')
      remove('message.txt')
      await waitFor(() => expect(box().value).toBe(L1))
      await waitFor(async () => expect((await entries(st)).map((e) => e.text)).toEqual([L2]))
      v.unmount()
      reload()
      render(ui('general', c, st))
      // the words still held come in front of what the draft holds (L1, restored by Remove)
      await waitFor(() => expect(box().value).toBe(`${L2}\n\n${L1}`))
    })

    it('an accepted send drops the entries of the chips it sent; a later file keeps its own', async () => {
      const st = createMemoryStorage()
      const c = setup({})
      let accept: (v: unknown) => void = () => {}
      vi.spyOn(c, 'sendMessage').mockImplementation(
        () =>
          new Promise((r) => {
            accept = r
          }) as never,
      )
      const v = render(ui('general', c, st))
      await flush()
      await asFile(L1, 'message.txt')
      fireEvent.click(screen.getByRole('button', { name: 'Send' })) // in flight
      await asFile(L2, 'message.txt') // a later file, made while that send waits (the sent one is no longer a chip, so its name is free)
      await act(async () => accept({ clientMsgId: 'm', state: 'sent' }))
      await waitFor(async () => expect((await entries(st)).map((e) => e.text)).toEqual([L2]))
      v.unmount()
      reload()
      render(ui('general', c, st))
      await waitFor(() => expect(box().value).toBe(L2))
    })
  })

  describe('S3: a send in flight', () => {
    it('leaving and coming back meanwhile does not put the words back; once accepted nothing is left', async () => {
      const st = createMemoryStorage()
      const c = setup({})
      let accept: (v: unknown) => void = () => {}
      vi.spyOn(c, 'sendMessage').mockImplementation(
        () =>
          new Promise((r) => {
            accept = r
          }) as never,
      )
      const v = render(ui('general', c, st))
      await flush()
      await asFile(L1, 'message.txt')
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      v.rerender(ui('errands', c, st))
      await flush()
      v.rerender(ui('general', c, st))
      await flush()
      await act(async () => accept({ clientMsgId: 'm', state: 'sent' }))
      await flush()
      expect(box().value).toBe('')
      expect(await entries(st)).toEqual([])
    })

    it('a refused send leaves the words recoverable exactly once', async () => {
      const st = createMemoryStorage()
      const c = setup({})
      vi.spyOn(c, 'sendMessage').mockRejectedValue(new Error('refused'))
      const v = render(ui('general', c, st))
      await flush()
      await asFile(L1, 'message.txt')
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("Couldn't send"))
      expect(box().value).toBe('') // the file is back as a chip; its words stay in it
      expect(chipNames()).toEqual(['message.txt'])
      v.unmount()
      reload()
      render(ui('general', c, st))
      await waitFor(() => expect(box().value).toBe(L1))
      await flush()
      expect(box().value.length).toBe(32_001)
      expect(await entries(st)).toEqual([])
    })
  })

  describe('S4: Remove, then leaving', () => {
    it('the words go to the thread that is open, never the other; the entry goes only once the draft holds them', async () => {
      const st = createMemoryStorage()
      const c = setup({})
      const v = render(ui('general', c, st))
      await flush()
      await asFile(L1, 'message.txt')
      remove('message.txt')
      v.rerender(ui('errands', c, st))
      await flush()
      expect(box().value).toBe('')
      v.rerender(ui('general', c, st))
      await waitFor(() => expect(box().value).toBe(L1))
      expect(await entries(st)).toEqual([])
    })

    it('a draft that cannot be saved leaves the entry, so the next open still has the words', async () => {
      const inner = createMemoryStorage()
      let failing = false
      const st: Storage = {
        ...inner,
        put: async (s, k, v) => {
          if (failing && s === 'drafts' && k === 'general') throw new Error('quota')
          return inner.put(s, k, v)
        },
      }
      const c = setup({})
      const v = render(ui('general', c, st))
      await flush()
      await asFile(L1, 'message.txt')
      failing = true
      remove('message.txt')
      await flush()
      expect((await entries(st)).map((e) => e.text)).toEqual([L1])
      failing = false
      v.unmount()
      reload()
      render(ui('general', c, st))
      await waitFor(() => expect(box().value.includes(L1)).toBe(true))
    })
  })

  describe('S5: the words cannot be kept', () => {
    it('the box keeps the text, no file is left, and the owner is told', async () => {
      const inner = createMemoryStorage()
      const st: Storage = {
        ...inner,
        put: async (s, k, v) => {
          if (k.startsWith('file:')) throw new Error('quota')
          return inner.put(s, k, v)
        },
      }
      const c = setup({})
      render(ui('general', c, st))
      await flush()
      fireEvent.change(box(), { target: { value: L1 } })
      fireEvent.click(screen.getByTestId('send-as-file'))
      await waitFor(() =>
        expect(screen.getAllByRole('alert').map((a) => a.textContent?.trim())).toContain(
          "Couldn't save your message. Try again.",
        ),
      )
      expect(box().value).toBe(L1)
      expect(screen.queryAllByTestId('chip')).toHaveLength(0)
    })

    it('Remove uses the file’s own words, whatever the store says', async () => {
      const inner = createMemoryStorage()
      let broken = false
      const st: Storage = {
        ...inner,
        get: async (s, k) => {
          if (broken && k.startsWith('file:')) throw new Error('unreadable')
          return inner.get(s, k)
        },
      }
      const c = setup({})
      render(ui('general', c, st))
      await flush()
      await asFile(L1, 'message.txt')
      broken = true
      remove('message.txt')
      await waitFor(() => expect(box().value).toBe(L1))
    })

    it('another tab opening the thread does not take this tab’s file words', async () => {
      const st = createMemoryStorage()
      const c = setup({})
      const a = render(ui('general', c, st))
      await flush()
      await asFile(L1, 'message.txt')
      const chipsOfA = useComposerStore.getState().chips
      a.unmount()
      reset() // tab B has no chips of its own
      sessionStorage.setItem(TAB_KEY, 'tab-b')
      const b = render(ui('general', c, st))
      await flush()
      expect(box().value).toBe('')
      expect((await entries(st)).map((e) => e.text)).toEqual([L1])
      b.unmount()
      sessionStorage.setItem(TAB_KEY, 'tab-a')
      act(() => useComposerStore.setState({ chips: chipsOfA }))
      render(ui('general', c, st))
      await flush()
      remove('message.txt')
      await waitFor(() => expect(box().value).toBe(L1))
    })
  })

  describe('M1: text typed while the words are being kept', () => {
    it('stays in the box, and its entry is dropped, so Remove or a reload never duplicates it', async () => {
      const inner = createMemoryStorage()
      let release: () => void = () => {}
      const st: Storage = {
        ...inner,
        put: (s, k, v) =>
          k.startsWith('file:')
            ? new Promise<void>((r) => {
                release = () => void inner.put(s, k, v).then(r)
              })
            : inner.put(s, k, v),
      }
      const c = setup({})
      const v = render(ui('general', c, st))
      await flush()
      fireEvent.change(box(), { target: { value: L1 } })
      fireEvent.click(screen.getByTestId('send-as-file'))
      await waitFor(() => expect(chipNames()).toContain('message.txt'))
      await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('ready'))
      fireEvent.change(box(), { target: { value: `${L1} and more` } }) // typed during the save
      await act(async () => release())
      await flush()
      expect(box().value).toBe(`${L1} and more`)
      expect(await entries(inner)).toEqual([])
      remove('message.txt')
      await flush()
      expect(box().value).toBe(`${L1} and more`)
      v.unmount()
    })
  })

  it('keeps a newer reply target when an earlier send completes', async () => {
    const c = setup({})
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof c.sendMessage>>>()
    const sent = vi.spyOn(c, 'sendMessage').mockImplementationOnce(() => pending.promise)
    render(ui('general', c, createMemoryStorage()))
    await flush()
    const quote = (id: string) =>
      act(() => useComposerStore.getState().setReplyTo('general', { id, author: 'agent', excerpt: id }))
    const sendWords = (value: string) => {
      fireEvent.change(box(), { target: { value } })
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    }
    quote('first')
    sendWords('reply one')
    quote('second')
    expect(screen.getByTestId('reply-bar').textContent).toContain('second')
    await act(async () => pending.resolve({ clientMsgId: 'one', state: 'sent' }))
    sendWords('reply two')
    expect(sent).toHaveBeenCalledTimes(2)
    expect(sent.mock.calls[1]?.[0].replyTo).toBe('second')
  })
})

// Kept-words entries of another tab: taken only when that tab is gone. Each tab holds a Web Lock named for its id for the life of
// its page; `navigator.locks.query()` shows which tabs are still there. Where the API is missing an entry older than 24 hours may
// be taken. Tests use a fake locks object (a test DOM has none).
describe('text file words tabs', () => {
  const TAB_KEY = 'talos.composer.tab'
  const WORDS = 'the words of a long message'
  const DAY = 24 * 60 * 60 * 1000
  const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })

  type Entry = { chip: string; text: string; tab: string; at?: number }
  const put = (st: Storage, thread: string, list: Entry[]) => st.put('drafts', `file:${thread}`, list)
  const entries = async (st: Storage, thread = 'general') =>
    ((await st.get('drafts', `file:${thread}`)) ?? []) as Entry[]

  /** A locks object that records which names are held: a tab "is there" while its name is in `held`. */
  function fakeLocks(held: string[]) {
    const names = new Set(held)
    return {
      names,
      request: vi.fn(async (name: string, a: unknown, b?: () => unknown) => {
        const opts = (typeof a === 'function' ? {} : a) as { ifAvailable?: boolean }
        const cb = (typeof a === 'function' ? a : b) as (lock: unknown) => unknown
        if (name.startsWith('talos-composer-tab:')) {
          if (opts.ifAvailable && names.has(name)) return cb(null) // held by another page
          names.add(name) // held for the page's life: the callback never ends
          cb({ name })
          return new Promise(() => {})
        }
        return cb({ name }) // the short critical sections run at once
      }),
      query: vi.fn(async () => ({ held: [...names].map((name) => ({ name })), pending: [] })),
    }
  }
  const setLocks = (v: unknown) => Object.defineProperty(navigator, 'locks', { value: v, configurable: true })

  beforeEach(() => {
    reset()
    sessionStorage.setItem(TAB_KEY, 'tab-a')
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    sessionStorage.removeItem(TAB_KEY)
    Reflect.deleteProperty(navigator, 'locks')
  })

  const ui = (t: string, client: ReturnType<typeof setup>, storage: Storage) => (
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId={t} placeholder="Message" />
      </ClientProvider>
    </StorageProvider>
  )
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const flush = () => act(async () => {})
  /** A store whose draft read waits until `release()`, as the tab-lock, locks.query and iOS visibility waits can make it. */
  function slowDraft(inner: Storage) {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const st: Storage = {
      ...inner,
      get: async (s, k) => {
        if (s === 'drafts' && k === 'general') await gate
        return inner.get(s, k)
      },
    }
    return { st, release }
  }

  describe('with Web Locks', () => {
    it('the entries of a tab that is still there are left alone', async () => {
      setLocks(fakeLocks(['talos-composer-tab:tab-b']))
      const st = createMemoryStorage()
      await put(st, 'general', [{ chip: 'k1', text: WORDS, tab: 'tab-b', at: Date.now() - 3 * DAY }])
      render(ui('general', setup({}), st))
      await flush()
      expect(box().value).toBe('')
      expect((await entries(st)).map((e) => e.text)).toEqual([WORDS])
    })

    it('the entries of a tab that is gone come back once, into their own thread', async () => {
      setLocks(fakeLocks([]))
      const st = createMemoryStorage()
      await put(st, 'general', [{ chip: 'k1', text: WORDS, tab: 'tab-gone', at: Date.now() }])
      await put(st, 'errands', [{ chip: 'k2', text: 'other thread words', tab: 'tab-gone', at: Date.now() }])
      const view = render(ui('general', setup({}), st))
      await waitFor(() => expect(box().value).toBe(WORDS))
      expect(await entries(st)).toEqual([])
      expect((await entries(st, 'errands')).map((e) => e.text)).toEqual(['other thread words']) // that thread's own open takes it
      view.unmount()
      reset()
      render(ui('general', setup({}), st))
      await waitFor(() => expect(box().value).toBe(WORDS))
      await flush()
      expect(box().value).toBe(WORDS)
      expect(((await loadDraft(st, 'general')).match(/the words/g) ?? []).length).toBe(1)
    })
  })

  describe('typing before a slow draft read, then leaving', () => {
    it('leaves the stored draft and the kept words intact', async () => {
      const inner = createMemoryStorage()
      await inner.put('drafts', 'general', 'the stored draft')
      await put(inner, 'general', [{ chip: 'k1', text: WORDS, tab: 'tab-a', at: Date.now() }])
      const { st, release } = slowDraft(inner)
      const client = setup({})
      const view = render(ui('general', client, st))
      await flush()
      fireEvent.change(box(), { target: { value: 'typed before the read ended' } })
      view.rerender(ui('errands', client, st))
      await flush()
      release()
      await flush()
      await flush()
      expect(await loadDraft(inner, 'general')).toBe(`${WORDS}\n\nthe stored draft`)
      expect(await entries(inner)).toEqual([])
    })
  })

  describe('without Web Locks', () => {
    it('an entry older than 24 hours is taken; a newer one, and one with no time, are not', async () => {
      const st = createMemoryStorage()
      await put(st, 'general', [
        { chip: 'old', text: 'old words', tab: 'tab-b', at: Date.now() - DAY - 60_000 },
        { chip: 'new', text: 'new words', tab: 'tab-b', at: Date.now() - DAY + 3_600_000 },
        { chip: 'none', text: 'timeless words', tab: 'tab-b' },
      ])
      render(ui('general', setup({}), st))
      await waitFor(() => expect(box().value).toBe('old words'))
      expect((await entries(st)).map((e) => e.chip)).toEqual(['new', 'none'])
    })
  })

  describe('one page asking for its id twice at once', () => {
    it('keeps one id and one lock: its own second request never makes it think it is a duplicate', async () => {
      const locks = fakeLocks([])
      setLocks(locks)
      const { tabReady } = await import('../../src/features/composer/fileWords.ts')
      const [a, b] = await Promise.all([tabReady(), tabReady()])
      expect(a).toBe('tab-a')
      expect(b).toBe('tab-a')
      expect(sessionStorage.getItem(TAB_KEY)).toBe('tab-a')
      expect([...locks.names].filter((n) => n.startsWith('talos-composer-tab:'))).toEqual(['talos-composer-tab:tab-a'])
    })
  })

  it('adds typing from a closed box after the recovered draft on the next open', async () => {
    const inner = createMemoryStorage()
    await inner.put('drafts', 'general', 'stored draft')
    await put(inner, 'general', [{ chip: 'k1', text: WORDS, tab: 'tab-a', at: Date.now() }])
    const { st, release } = slowDraft(inner)
    const client = setup({})
    const first = render(ui('general', client, st))
    await flush()
    fireEvent.change(box(), { target: { value: 'early edit' } })
    first.unmount()
    render(ui('general', client, st))
    await act(async () => release())
    expect(box().value).toBe(`${WORDS}\n\nstored draft\n\nearly edit`)
    expect(await loadDraft(inner, 'general')).toBe(box().value)
  })
})
