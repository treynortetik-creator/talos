// The words of "Send as a text file", kept aside as a LIST of entries (one per file, each with the chip it belongs to and the tab
// that made it) until the file's send is accepted or the owner removes the file. Review round: second file, send in flight,
// remove then leave, a save that fails, text typed during the save, and a second tab.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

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
