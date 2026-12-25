import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearAfterSessionEnd, clearLocalData, useSession } from '../../src/features/auth/session.ts'
import { Composer } from '../../src/features/composer/Composer.tsx'
import {
  type Chip,
  prefillComposer,
  resetComposer,
  UPLOAD_STALL_MS,
  uploadChip,
  useComposerStore,
} from '../../src/features/composer/composerStore.ts'
import { resetLimits } from '../../src/features/health/limits.ts'
import { AccountSection } from '../../src/features/settings/sections.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { deleteDeviceKey, ensureDeviceKey } from '../../src/lib/deviceKey.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { discardUnsent } from '../../src/lib/unsent.ts'
import { UploadStalledError, uploadWithStallLimit } from '../../src/lib/uploadStall.ts'
import { setup } from '../cards/helpers.tsx'

// A draft can be set aside while another message is written, then put back or deleted. Nothing typed is lost on the way.
describe('set aside draft', () => {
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
        const had = {
          text: box().value,
          chips: chips().length,
          quotes: screen.queryAllByTestId('composer-quote').length,
        }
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
        const has = {
          text: box().value,
          chips: chips().length,
          quotes: screen.queryAllByTestId('composer-quote').length,
        }
        expect(has, leave).toEqual(had)
        expect(strip(), leave).toBeNull()
        cleanup()
      }
    })
  })
})

// What the composer holds in memory (words of a send that failed, a prefill, dropped files, attachments, a quoted message)
// goes when any session ends, whatever the reason: it is per-tab memory that no queue, Discard or other tab can reach, so
// words left in it could go out later under another device key or after the owner signed out elsewhere. A send or an
// attach that was started before a wipe never puts anything back after it.
describe('sign out clears composer', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useComposerStore.setState(useComposerStore.getInitialState())
    useSession.setState({ status: 'loading', me: null, offline: false })
    localStorage.clear()
  })

  const REFUSED = new DOMException('The quota has been exceeded.', 'QuotaExceededError')
  const chip = (key: string): Chip => ({
    key,
    name: `${key}.txt`,
    state: 'ready',
    ref: { id: key, name: `${key}.txt`, mime: 'text/plain', size: 1 } as never,
    file: new File(['x'], `${key}.txt`),
  })

  const boxOn = (storage: Storage, client: unknown) => (
    <StorageProvider storage={storage}>
      <ClientProvider client={client as never}>
        <Composer threadId="general" />
      </ClientProvider>
    </StorageProvider>
  )
  const textbox = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
  const sendButton = () => screen.getByRole('button', { name: 'Send' })

  /** Every send stays in flight until the test fails it. */
  function setup() {
    const storage = createMemoryStorage()
    const client = createFakeClient()
    const rejects: Array<(e: Error) => void> = []
    vi.spyOn(client, 'sendMessage').mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejects.push(reject)
        }),
    )
    const ui = boxOn(storage, client)
    const failAll = () =>
      act(async () => {
        for (const reject of rejects) reject(REFUSED)
      })
    return { storage, client, ui, failAll }
  }

  /** The next box on the thread: its text, and what it left in the drafts store once it is gone. */
  async function nextBoxIsEmpty(s: { storage: Storage; ui: React.ReactElement }) {
    const box = render(s.ui)
    await waitFor(() => expect(textbox()).toBeTruthy())
    expect(textbox().value).toBe('')
    box.unmount()
    expect(await s.storage.get('drafts', 'general')).toBeUndefined()
  }

  describe('a session end', () => {
    it('the words of a failed send are gone, and the next box does not save them', async () => {
      const s = setup()
      const first = render(s.ui)
      await userEvent.type(textbox(), 'private words')
      await userEvent.click(sendButton())
      first.unmount()
      await s.failAll() // the send failed after the owner left: the words wait in the store
      expect(useComposerStore.getState().sendFailure.general?.texts).toEqual(['private words'])
      await clearLocalData(s.storage)
      expect(useComposerStore.getState().sendFailure).toEqual({})
      await nextBoxIsEmpty(s)
    })

    it('a prefill, dropped files, attachments and a quoted message are gone', async () => {
      const s = setup()
      act(() => {
        prefillComposer('general', 're: private item')
        useComposerStore.getState().dropFiles('general', [new File(['x'], 'dropped.txt')])
        useComposerStore.getState().setChips('general', [chip('a')])
        useComposerStore.getState().setReplyTo('general', { id: 'm_1', author: 'agent', excerpt: 'private excerpt' })
      })
      await clearLocalData(s.storage)
      const st = useComposerStore.getState()
      expect([st.prefill, st.dropped, st.chips, st.replyTo]).toEqual([{}, {}, {}, {}])
      await nextBoxIsEmpty(s)
    })

    // Settings runs: stop the client, wipe, and only then mark the session anonymous. A send that fails while the wipe is
    // still running must not put its words back after the composer was emptied.
    it('a send that fails while Settings is wiping does not come back (the real order: wipe first, anon last)', async () => {
      useSession.setState({ status: 'authed', me: null, offline: false })
      const base = createMemoryStorage()
      let openGate!: () => void
      const gate = new Promise<void>((r) => {
        openGate = r
      })
      let atDrafts = false
      const storage: Storage = {
        ...base,
        async clear(name) {
          if (name === 'drafts') {
            atDrafts = true
            await gate
          }
          return base.clear(name)
        },
      }
      const s = { ...setup(), storage }
      const sends: Array<(e: Error) => void> = []
      vi.spyOn(s.client, 'sendMessage').mockImplementation(
        () =>
          new Promise((_, reject) => {
            sends.push(reject)
          }),
      )
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
          String(url).includes('logout') ? new Response(null, { status: 204 }) : Response.json([]),
        ),
      )
      const first = render(boxOn(storage, s.client))
      await userEvent.type(textbox(), 'private words')
      await userEvent.click(sendButton())
      first.unmount() // the owner goes to Settings
      render(
        <ClientProvider client={s.client}>
          <StorageProvider storage={storage}>
            <MemoryRouter initialEntries={['/settings']}>
              <Routes>
                <Route path="*" element={<AccountSection readOnly={false} />} />
              </Routes>
            </MemoryRouter>
          </StorageProvider>
        </ClientProvider>,
      )
      await userEvent.click(screen.getByRole('button', { name: 'Sign out of this device' }))
      await waitFor(() => expect(atDrafts).toBe(true))
      expect(useSession.getState().status).toBe('authed') // setAnon is the last step
      await act(async () => {
        for (const reject of sends) reject(new TalosClientError('internal', 'Signed out'))
      })
      await act(async () => openGate())
      await waitFor(() => expect(useSession.getState().status).toBe('anon'))
      expect(useComposerStore.getState().sendFailure).toEqual({})
      await nextBoxIsEmpty({ storage: base, ui: boxOn(base, s.client) })
    })

    it('files still waiting in an attach loop do not come back as attachments after the wipe', async () => {
      const s = setup()
      const rejects: Array<(e: Error) => void> = []
      vi.spyOn(s.client, 'uploadMedia').mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejects.push(reject)
          }),
      )
      const first = render(s.ui)
      await waitFor(() => expect(textbox()).toBeTruthy())
      act(() =>
        useComposerStore.getState().dropFiles('general', [new File(['a'], 'one.txt'), new File(['secret'], 'two.txt')]),
      )
      await waitFor(() => expect(rejects.length).toBe(1))
      await clearLocalData(s.storage) // sign-out, while the first upload is still going
      expect(useComposerStore.getState().chips).toEqual({})
      await act(async () => rejects[0]?.(new TypeError('Failed to fetch')))
      first.unmount()
      // the second file was never started: the loop saw the wipe
      expect(rejects.length).toBe(1)
      expect(useComposerStore.getState().chips.general ?? []).toEqual([])
    })

    it('an upload cut off part way is not sent again after the wipe', async () => {
      const s = setup()
      const upload = vi.spyOn(s.client, 'uploadMedia').mockImplementation((_blob, meta) => {
        meta.onProgress?.(0.5)
        return new Promise(() => {}) // the network is gone: no answer, no error
      })
      vi.useFakeTimers()
      try {
        const done = uploadChip(s.client, 'general', new File(['secret'], 'one.txt'))
        await clearLocalData(s.storage) // sign-out, while the upload is silent
        await vi.advanceTimersByTimeAsync(UPLOAD_STALL_MS * 3)
        expect(await done).toBe(false)
        expect(upload).toHaveBeenCalledTimes(1)
        expect(useComposerStore.getState().chips.general ?? []).toEqual([])
      } finally {
        vi.useRealTimers()
      }
    })

    it('an upload from outside the message box is not sent again after the wipe either', async () => {
      const s = setup()
      const upload = vi.spyOn(s.client, 'uploadMedia').mockImplementation((_blob, meta) => {
        meta.onProgress?.(0.5)
        return new Promise(() => {})
      })
      vi.useFakeTimers()
      try {
        const rejected = expect(
          uploadWithStallLimit(s.client, new File(['secret'], 'one.txt'), { name: 'one.txt' }),
        ).rejects.toThrow(UploadStalledError)
        await clearLocalData(s.storage)
        await vi.advanceTimersByTimeAsync(UPLOAD_STALL_MS * 3)
        await rejected
        expect(upload).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('a draft not yet saved when the box goes away is not saved after the wipe', async () => {
      const s = setup()
      const first = render(s.ui)
      await userEvent.type(textbox(), 'typed a moment ago') // the 300 ms save has not fired
      const wiping = clearLocalData(s.storage)
      first.unmount() // the page leaves: the box flushes what it has not saved
      await wiping
      await act(async () => {})
      expect(await s.storage.get('drafts', 'general')).toBeUndefined()
    })

    it.each([['revoked'], ['expired'], ['device_changed']])(
      'a session that ends with reason %j empties the composer',
      async (reason) => {
        const s = setup()
        act(() => {
          useComposerStore.getState().addSendFailure('general', 'words', 'Could not send')
          prefillComposer('general', 're: item')
          useComposerStore.getState().setChips('general', [chip('a')])
        })
        await clearAfterSessionEnd(s.storage, reason)
        const st = useComposerStore.getState()
        expect([st.sendFailure, st.prefill, st.chips]).toEqual([{}, {}, {}])
      },
    )
  })

  describe('words that were in the composer when the session ended', () => {
    it.each([['expired'], ['signed_in_again'], ['device_changed']])(
      'do not come back after reason %j, a real device-key replacement, Discard, or another tab signing out',
      async (reason) => {
        const s = setup()
        const first = render(s.ui)
        await userEvent.type(textbox(), 'private words')
        await userEvent.click(sendButton())
        first.unmount()
        await s.failAll() // the send failed after the owner left: the words wait in the store
        expect(useComposerStore.getState().sendFailure.general?.texts).toEqual(['private words'])
        await clearAfterSessionEnd(s.storage, reason)
        expect(useComposerStore.getState().sendFailure).toEqual({}) // nothing is left in this tab's memory to come back
        // the key is replaced for real: the next sign-in on this device signs with a different key
        const before = await ensureDeviceKey(s.storage)
        await deleteDeviceKey(s.storage)
        expect((await ensureDeviceKey(s.storage)).deviceId).not.toBe(before.deviceId)
        await discardUnsent(s.storage) // "Discard" on the sign-in page
        // another tab signs out: it empties the shared storage, which cannot reach this tab's memory
        for (const name of ['cache', 'drafts', 'outbox', 'blobs', 'schedules'] as const) await s.storage.clear(name)
        await nextBoxIsEmpty(s)
        expect(s.client.sendMessage).toHaveBeenCalledTimes(1) // only the first, failed one
      },
    )

    // The close can also land while the message is being signed. The row is still saved, and the box does not give up silently.
    it.each([
      ['expired', true],
      ['expired', false],
      ['signed_in_again', true],
    ])(
      'a message pressed as the session ends (%s) while it is being signed stays queued (box mounted: %s)',
      async (reason, mounted) => {
        useSession.setState({ status: 'authed', me: null, offline: false })
        const storage = createMemoryStorage()
        let openGate!: () => void
        const gate = new Promise<void>((r) => {
          openGate = r
        })
        let atSigning = false
        const real = crypto.subtle.sign.bind(crypto.subtle)
        vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (alg, key, data) => {
          if (!atSigning) {
            atSigning = true // the first signing after the box is mounted is the message
            await gate
          }
          return real(alg as never, key, data as BufferSource)
        })
        const client = createSocketClient({ storage, wsUrl: 'ws://127.0.0.1:9/ws', isOnline: () => false })
        await client.ensureDevice()
        render(boxOn(storage, client))
        await userEvent.type(textbox(), 'signed words')
        await userEvent.click(sendButton())
        await waitFor(() => expect(atSigning).toBe(true))
        client.close({ keepQueue: true })
        act(() => useSession.getState().setAnon())
        await clearAfterSessionEnd(storage, reason)
        if (!mounted) cleanup()
        await act(async () => openGate())
        await waitFor(async () => expect((await storage.all('outbox')).length).toBe(1))
        expect(useComposerStore.getState().sendFailure).toEqual({})
        cleanup()
        expect(await storage.get('drafts', 'general')).toBeUndefined()
        vi.restoreAllMocks()
      },
    )

    // A send caught by the close is left in the queue (where its removal routes apply) and the caller is told it is queued,
    // so the words are not also given back to the box.
    it.each([['expired'], ['signed_in_again']])(
      'a message pressed as the session ends (%s) stays queued and is not given back to the box',
      async (reason) => {
        useSession.setState({ status: 'authed', me: null, offline: false })
        const base = createMemoryStorage()
        let openGate!: () => void
        const gate = new Promise<void>((r) => {
          openGate = r
        })
        let atOutbox = false
        const storage: Storage = {
          ...base,
          async put(name, key, value) {
            if (name === 'outbox') {
              atOutbox = true
              await gate
            }
            return base.put(name, key, value)
          },
        }
        const client = createSocketClient({ storage, wsUrl: 'ws://127.0.0.1:9/ws', isOnline: () => false })
        await client.ensureDevice()
        render(boxOn(storage, client))
        await userEvent.type(textbox(), 'queued words')
        await userEvent.click(sendButton())
        await waitFor(() => expect(atOutbox).toBe(true))
        // what the session code does on the end: stop the client, go anonymous, empty what that reason empties
        client.close({ keepQueue: true })
        act(() => useSession.getState().setAnon())
        await clearAfterSessionEnd(storage, reason)
        cleanup() // the Gate unmounts the box
        await act(async () => openGate())
        await waitFor(async () => expect((await base.all('outbox')).length).toBe(1))
        expect(useComposerStore.getState().sendFailure).toEqual({})
        expect(await base.get('drafts', 'general')).toBeUndefined()
      },
    )
  })
})
