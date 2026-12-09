// Kept-words entries of another tab: taken only when that tab is gone. Each tab holds a Web Lock named for its id for the life of
// its page; `navigator.locks.query()` shows which tabs are still there. Where the API is missing an entry older than 24 hours may
// be taken. Tests use a fake locks object (a test DOM has none).
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const TAB_KEY = 'talos.composer.tab'
const WORDS = 'the words of a long message'
const DAY = 24 * 60 * 60 * 1000
const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })

type Entry = { chip: string; text: string; tab: string; at?: number }
const put = (st: Storage, thread: string, list: Entry[]) => st.put('drafts', `file:${thread}`, list)
const entries = async (st: Storage, thread = 'general') => ((await st.get('drafts', `file:${thread}`)) ?? []) as Entry[]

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
  it('this tab holds a lock named for its id', async () => {
    const locks = fakeLocks([])
    setLocks(locks)
    render(ui('general', setup({}), createMemoryStorage()))
    await flush()
    expect(locks.names.has('talos-composer-tab:tab-a')).toBe(true)
  })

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

  it('two boxes opening together take an entry once', async () => {
    setLocks(fakeLocks([]))
    const st = createMemoryStorage()
    await put(st, 'general', [{ chip: 'k1', text: WORDS, tab: 'tab-gone', at: Date.now() }])
    const client = setup({})
    render(
      <>
        {ui('general', client, st)}
        {ui('general', client, st)}
      </>,
    )
    await flush()
    await flush()
    expect(((await loadDraft(st, 'general')).match(/the words/g) ?? []).length).toBe(1)
    expect(await entries(st)).toEqual([])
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

describe('a duplicated tab', () => {
  it('copies the id, finds its lock held, takes a new id, and never takes the first tab’s entries', async () => {
    const locks = fakeLocks(['talos-composer-tab:tab-a']) // the first tab, still open, holds tab-a
    setLocks(locks)
    const st = createMemoryStorage()
    await put(st, 'general', [{ chip: 'k1', text: WORDS, tab: 'tab-a', at: Date.now() }]) // the first tab's live entry
    render(ui('general', setup({}), st)) // the duplicate: sessionStorage says tab-a too
    await flush()
    await flush()
    const mine = sessionStorage.getItem(TAB_KEY)
    expect(mine).not.toBe('tab-a')
    expect(locks.names.has(`talos-composer-tab:${mine}`)).toBe(true)
    expect(box().value).toBe('')
    expect((await entries(st)).map((e) => e.text)).toEqual([WORDS])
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
