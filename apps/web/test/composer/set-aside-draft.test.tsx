// A draft can be set aside while another message is written, then put back or deleted. Nothing typed is lost on the way.
import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { resetLimits } from '../../src/features/health/limits.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const PLAN = 'Plan the garden: beds, paths and the shed'
const QUICK = 'Quick question: is the shop open?'

beforeEach(resetComposer)
afterEach(() => {
  cleanup()
  resetLimits()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 5))))
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
const type = (value: string) => fireEvent.change(box(), { target: { value } })
const chips = () => screen.queryAllByTestId('chip')
/** The "Saved for later (n)" row of the + menu, which is opened to look. */
const strip = () => {
  if (!screen.queryByRole('button', { name: 'Photo library' })) openMenu()
  return screen.queryByTestId('aside-toggle')
}
const shut = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
const rows = () => screen.queryAllByTestId('aside-draft')

const ui = (storage: Storage, client: ReturnType<typeof setup>, threadId: string) => (
  <StorageProvider storage={storage}>
    <ClientProvider client={client}>
      <Composer threadId={threadId} placeholder="Message" />
    </ClientProvider>
  </StorageProvider>
)
async function mount(storage = createMemoryStorage(), threadId = 'general') {
  const client = setup({})
  const view = render(ui(storage, client, threadId))
  await flush()
  return { storage, client, view, open: (id: string) => view.rerender(ui(storage, client, id)) }
}
/** A reload: the page's memory is gone, the device store stays. */
async function reload(m: { view: { unmount(): void }; storage: Storage }) {
  m.view.unmount()
  await flush()
  resetComposer()
  return mount(m.storage)
}
function openMenu() {
  const plus = screen.getByRole('button', { name: 'Attach' })
  fireEvent.pointerDown(plus, { button: 0, ctrlKey: false })
  fireEvent.click(plus)
}
async function setAside() {
  if (!screen.queryByRole('button', { name: 'Save for later' })) openMenu()
  fireEvent.click(screen.getByRole('button', { name: 'Save for later' }))
  await flush()
}
async function openStrip() {
  const row = strip() as HTMLElement
  if (row.getAttribute('aria-expanded') !== 'true') fireEvent.click(row)
  await flush()
}
async function putBack(n = 0) {
  fireEvent.click(screen.getAllByRole('button', { name: /^Put back/ })[n] as HTMLElement)
  await flush()
}
async function attach(name = 'notes.txt') {
  act(() => useComposerStore.getState().dropFiles('general', [new File(['words'], name, { type: 'text/plain' })]))
  await waitFor(() => expect(chips().at(-1)?.getAttribute('data-state')).toBe('ready'))
}

describe('a draft set aside', () => {
  it('empties the box for another message and comes back after that one is sent', async () => {
    const { client } = await mount()
    const send = vi.spyOn(client, 'sendMessage')
    expect(strip()).toBeNull()
    shut()
    type(PLAN)
    await setAside()
    expect(box().value).toBe('')
    expect(strip()?.textContent).toContain('Saved for later (1)')
    shut()
    type(QUICK)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await flush()
    expect(send.mock.calls.map((c) => c[0].text)).toEqual([QUICK])
    await openStrip()
    await putBack()
    expect(box().value).toBe(PLAN)
    expect(strip()).toBeNull()
  })

  it('changes places with what the box holds: neither is lost', async () => {
    await mount()
    type(PLAN)
    await setAside()
    type(QUICK)
    await openStrip()
    await putBack()
    expect(box().value).toBe(PLAN)
    // the box takes the focus a frame later, which would close a menu opened before that
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))))
    expect(strip()?.textContent).toContain('Saved for later (1)')
    await openStrip()
    expect(rows()[0]?.textContent).toContain(QUICK)
  })

  it('is deleted only after a second tap, and the box is left alone', async () => {
    const m = await mount()
    type(PLAN)
    await setAside()
    type(QUICK)
    await openStrip()
    fireEvent.click(screen.getByRole('button', { name: /^Delete draft/ }))
    await flush()
    expect(rows()).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: /^Yes, delete/ }))
    await flush()
    expect(rows()).toHaveLength(1) // a double tap on the cross is no yes
    await act(async () => void (await new Promise((r) => setTimeout(r, t(550)))))
    fireEvent.click(screen.getByRole('button', { name: /^Yes, delete/ }))
    await flush()
    expect(strip()).toBeNull()
    expect(box().value).toBe(QUICK)
    await reload(m)
    expect(strip()).toBeNull()
  })

  it('survives a reload, and so does the message written meanwhile', async () => {
    const m = await mount()
    type(PLAN)
    await setAside()
    type(QUICK)
    await reload(m)
    expect(box().value).toBe(QUICK)
    expect(strip()?.textContent).toContain('Saved for later (1)')
    await openStrip()
    await putBack()
    expect(box().value).toBe(PLAN)
    expect(strip()?.textContent).toContain('Saved for later (1)')
  })

  it('stays with its own thread', async () => {
    const m = await mount()
    type(PLAN)
    await setAside()
    m.open('errands')
    await flush()
    expect(strip()).toBeNull()
    m.open('general')
    await flush()
    expect(strip()).not.toBeNull()
  })

  it('leaves the box as it is when the device cannot save it, and says so', async () => {
    const storage = createMemoryStorage()
    await mount(storage)
    type(PLAN)
    vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('full'))
    await setAside()
    expect(box().value).toBe(PLAN)
    expect(strip()).toBeNull()
    expect(screen.getByRole('alert').textContent).toMatch(/still in the box/)
  })

  it('keeps words typed while it was being saved in the box, and does not store them twice', async () => {
    const storage = createMemoryStorage()
    await mount(storage)
    type(PLAN)
    const put = storage.put
    let finish = () => {}
    vi.spyOn(storage, 'put').mockImplementationOnce(async (...a) => {
      await new Promise<void>((r) => {
        finish = r
      })
      await put(...a)
    })
    await setAside()
    type(`${PLAN} and a pond`)
    await act(async () => finish())
    await flush()
    expect(box().value).toBe(`${PLAN} and a pond`)
    expect(strip()).toBeNull()
  })

  it('a sign-out while it is being saved keeps nothing', async () => {
    const storage = createMemoryStorage()
    await mount(storage)
    type(PLAN)
    openMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Save for later' }))
    resetComposer()
    await storage.clear('drafts')
    await flush()
    expect(JSON.stringify(await storage.all('drafts'))).not.toContain('garden')
    expect(strip()).toBeNull()
  })
})

describe('what goes with it', () => {
  it('its files, quoted terminal output and reply come back, also after a reload', async () => {
    const m = await mount()
    type(PLAN)
    await attach()
    act(() => {
      const s = useComposerStore.getState()
      s.addQuote('general', { id: 'q1', label: 'Garden · 1 line', text: 'ls', truncated: false })
      s.setReplyTo('general', { id: 'm1', author: 'agent', excerpt: 'Which beds?' })
    })
    await setAside()
    expect(chips()).toHaveLength(0)
    expect(screen.queryByTestId('composer-quote')).toBeNull()
    expect(screen.queryByTestId('reply-bar')).toBeNull()
    const { client } = await reload(m)
    await openStrip()
    expect(rows()[0]?.textContent).toContain('1 file')
    await putBack()
    const send = vi.spyOn(client, 'sendMessage')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await flush()
    const sent = send.mock.calls[0]?.[0]
    expect(sent?.text).toContain(PLAN)
    expect(sent?.text).toContain('Garden · 1 line')
    expect(sent?.replyTo).toBe('m1')
    expect(sent?.attachments?.map((a) => a.name)).toEqual(['notes.txt'])
  })

  it('waits for a file still going up, and refuses one that failed, saying what to do', async () => {
    const { client } = await mount()
    type(PLAN)
    let fail = (_: Error) => {}
    vi.spyOn(client, 'uploadMedia').mockImplementation(
      () =>
        new Promise((_, no) => {
          fail = no
        }),
    )
    act(() => useComposerStore.getState().dropFiles('general', [new File(['x'], 'a.txt')]))
    await flush()
    await setAside()
    expect(box().value).toBe(PLAN)
    expect(screen.getByTestId('composer-note').textContent).toMatch(/Waiting for the upload to finish/)
    await act(async () => fail(new Error('no')))
    await setAside()
    expect(box().value).toBe(PLAN)
    expect(chips()).toHaveLength(1)
    expect(strip()).toBeNull()
    expect(screen.getByTestId('composer-note').textContent).toMatch(/didn't upload.*Remove it or add it again/)
  })

  it('the words of a long message sent as a text file are kept with it', async () => {
    const m = await mount()
    const long = 'word '.repeat(9000).trim()
    type(long)
    fireEvent.click(screen.getByTestId('send-as-file'))
    await waitFor(() => expect(box().value).toBe(''))
    type(PLAN)
    await setAside()
    expect(chips()).toHaveLength(0)
    await reload(m)
    expect(box().value).toBe('')
    await openStrip()
    await putBack()
    expect(box().value).toBe(`${long}\n\n${PLAN}`)
  })
})

describe('a newer draft that another window saved for the thread', () => {
  const OLD = 'Words both windows opened with'
  const NEWER = 'Newer words from the other window'
  const stored = (storage: Storage) => storage.get<string>('drafts', 'general')
  const saveTimer = () => act(async () => void (await new Promise((r) => setTimeout(r, t(400))))) // past the 300 ms save
  /** This window opened `OLD`; then the other one saved `NEWER`. */
  async function openedThenSavedElsewhere(old = OLD) {
    const storage = createMemoryStorage()
    if (old) await storage.put('drafts', 'general', old)
    const m = await mount(storage)
    expect(box().value).toBe(old)
    return { ...m, elsewhere: () => storage.put('drafts', 'general', NEWER) }
  }
  const send = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await flush()
  }

  it.each([
    ['set aside', setAside],
    ['sent', send],
  ])('is kept when the words this window opened are %s', async (_, empty) => {
    const m = await openedThenSavedElsewhere()
    await m.elsewhere()
    await empty()
    await saveTimer()
    expect(box().value).toBe('')
    expect(await stored(m.storage)).toBe(NEWER)
    await reload(m)
    expect(box().value).toBe(NEWER)
  })

  it.each([
    ['set aside', setAside],
    ['sent', send],
  ])('is kept when words typed here, not saved yet, are %s', async (_, empty) => {
    const m = await openedThenSavedElsewhere()
    type(PLAN)
    await m.elsewhere()
    await empty()
    await saveTimer()
    expect(await stored(m.storage)).toBe(NEWER)
  })

  it.each([
    ['set aside', setAside],
    ['sent', send],
  ])('is kept when a file without words is %s', async (_, empty) => {
    const m = await openedThenSavedElsewhere('')
    await attach()
    await m.elsewhere()
    await empty()
    await saveTimer()
    expect(chips()).toHaveLength(0)
    expect(await stored(m.storage)).toBe(NEWER)
  })
})

describe('leaving while a draft is being set aside', () => {
  const quote = () =>
    act(() =>
      useComposerStore.getState().addQuote('general', { id: 'q1', label: 'Garden', text: 'ls', truncated: false }),
    )
  it.each([
    ['words', async () => type(PLAN)],
    ['a file', () => attach()],
    ['quoted terminal output', async () => quote()],
    [
      'words, a file and a quote',
      async () => {
        type(PLAN)
        await attach()
        quote()
      },
    ],
  ])('keeps %s in the box only, not in the strip as well', async (_, fill) => {
    for (const leave of ['closed', 'other thread'] as const) {
      resetComposer()
      const storage = createMemoryStorage()
      const m = await mount(storage)
      await fill()
      const had = { text: box().value, chips: chips().length, quotes: screen.queryAllByTestId('composer-quote').length }
      const put = storage.put
      let finish = () => {}
      const slow = vi.spyOn(storage, 'put').mockImplementation(async (...a) => {
        if (a[1] === 'aside:general')
          await new Promise<void>((r) => {
            finish = r
          })
        await put(...a)
      })
      await setAside()
      if (leave === 'closed') m.view.unmount()
      else m.open('errands')
      await act(async () => finish())
      slow.mockRestore()
      await flush()
      if (leave === 'closed') await mount(storage)
      else m.open('general')
      await flush()
      const has = { text: box().value, chips: chips().length, quotes: screen.queryAllByTestId('composer-quote').length }
      expect(has, leave).toEqual(had)
      expect(strip(), leave).toBeNull()
      cleanup()
    }
  })
})
