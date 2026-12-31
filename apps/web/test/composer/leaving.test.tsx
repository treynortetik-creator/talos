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
  uploadChip,
  useComposerStore,
} from '../../src/features/composer/composerStore.ts'
import { resetLimits } from '../../src/features/health/limits.ts'
import { AccountSection } from '../../src/features/settings/sections.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { UPLOAD_STALL_MS } from '../../src/lib/uploadStall.ts'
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

  const flush = () => act(async () => {})
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const type = (value: string) => fireEvent.change(box(), { target: { value } })
  const chips = () => screen.queryAllByTestId('chip')
  /** The "Saved for later (n)" row of the + menu, which is opened to look. */
  const strip = () => {
    if (!screen.queryByRole('button', { name: 'Photo library' })) openMenu()
    return screen.queryByTestId('aside-toggle')
  }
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
        s.addQuotes('general', [{ id: 'q1', label: 'Garden · 1 line', text: 'ls', truncated: false }])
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
  })
})

// What the composer holds in memory goes when any session ends, or it could go out later under another device key. A send or an
// attach started before a wipe never puts anything back after it.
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

  it.each(['', 'next'])(
    'an app closed before a sent message is stored still has its words (typed since: %j)',
    async (next) => {
      const base = createMemoryStorage()
      const draft = () => base.get('drafts', 'general')
      let save: (() => void) | undefined
      const storage: Storage = {
        ...base,
        put: async (...a) => {
          if (a[0] === 'outbox') await new Promise<void>((r) => (save = r))
          await base.put(...a)
          if (a[0] === 'outbox' && !next) expect(await draft()).toBeUndefined() // in the same step
        },
      }
      render(boxOn(storage, createSocketClient({ storage, wsUrl: 'ws://127.0.0.1:9/ws', isOnline: () => false })))
      await userEvent.type(textbox(), 'first')
      await waitFor(async () => expect(await draft()).toBe('first'))
      await userEvent.click(sendButton())
      if (next) await userEvent.type(textbox(), next)
      await waitFor(async () =>
        expect([save === undefined, await draft()]).toEqual([false, next ? 'first\n\nnext' : 'first']),
      )
      save?.()
      await waitFor(async () => expect([(await base.all('outbox')).length, (await draft()) ?? '']).toEqual([1, next]))
    },
  )

  it.each(['', 'third'])('two quick sends leave only the words typed since in the draft: %j', async (next) => {
    const base = createMemoryStorage()
    const saves: (() => void)[] = []
    const storage: Storage = {
      ...base,
      put: async (...a) => {
        if (a[0] === 'outbox') await new Promise<void>((r) => saves.push(r))
        await base.put(...a)
      },
    }
    render(boxOn(storage, createSocketClient({ storage, wsUrl: 'ws://127.0.0.1:9/ws', isOnline: () => false })))
    await act(async () => {})
    for (const value of ['first', 'second']) {
      fireEvent.change(textbox(), { target: { value } })
      fireEvent.click(sendButton())
    }
    await waitFor(() => expect(saves).toHaveLength(2))
    if (next) saves.reverse() // the second is stored first, and waits for its turn
    for (const [i, save] of saves.entries()) {
      if (i && next) fireEvent.change(textbox(), { target: { value: next } })
      await act(async () => save())
      await waitFor(async () => expect(await base.all('outbox')).toHaveLength(i + 1))
      await act(() => new Promise<void>((r) => setTimeout(r)))
    }
    cleanup() // the thread is left before the 300 ms save
    await waitFor(async () => expect((await base.get('drafts', 'general')) ?? '').toBe(next))
  })

  describe('words that were in the composer when the session ended', () => {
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
  })
})
