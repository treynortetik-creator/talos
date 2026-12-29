import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const TAB_KEY = 'talos.composer.tab'
const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })
const ui = (t: string, client: ReturnType<typeof setup>, storage: Storage) => (
  <StorageProvider storage={storage}>
    <ClientProvider client={client}>
      <Composer threadId={t} placeholder="Message" />
    </ClientProvider>
  </StorageProvider>
)
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
const flush = () => act(async () => {})
beforeEach(() => {
  reset()
  sessionStorage.setItem(TAB_KEY, 'tab-a')
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  sessionStorage.removeItem(TAB_KEY)
})

// The words of "Send as a text file", kept aside as a LIST of entries (one per file, each with the chip it belongs to and the tab
// that made it) until the file's send is accepted or the owner removes the file. Review round: second file, send in flight,
// remove then leave, a save that fails, text typed during the save, and a second tab.
describe('text file words kept', () => {
  const L1 = 'a'.repeat(32_001)
  const L2 = 'b'.repeat(32_002)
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
  async function openDraft(st: Storage = createMemoryStorage(), c = setup()) {
    const v = render(ui('general', c, st))
    await flush()
    return { st, c, v }
  }
  const reload = () => reset() // the page's memory goes; the device's storage and this window's id stay
  const entries = async (st: Storage) => ((await st.get('drafts', 'file:general')) ?? []) as { text: string }[]
  const remove = (name: string) => fireEvent.click(screen.getByRole('button', { name: `Remove ${name}` }))

  describe('S2: more than one file', () => {
    it('Remove brings back its own file only; the other keeps its entry', async () => {
      const { st, c, v } = await openDraft()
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
  })

  describe('S3: a send in flight', () => {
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
      const { c, v } = await openDraft(st)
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
      const { v } = await openDraft(st)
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
  const WORDS = 'the words of a long message'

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

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'locks')
  })

  describe('with Web Locks', () => {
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
})
