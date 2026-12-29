import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { UNFINISHED_NOTE } from '../../src/features/composer/useChipRefs.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

// Issue 848: a reload kept the caption of a draft but dropped its ready attachment. The chip's upload reference (the media id
// the bridge keeps, never the file's bytes) is stored beside the draft and the chip comes back ready.
describe('reload keeps attachment', () => {
  const CAPTION = 'Please review the attached notes'
  const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })

  beforeEach(reset)
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  const ui = (client: ReturnType<typeof setup>, storage: Storage) => (
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>
  )
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const flush = () => act(async () => {})
  const chips = () => screen.queryAllByTestId('chip')

  /** Types the caption, attaches notes.txt and waits until the chip is ready. */
  async function draftWithReadyFile(storage: Storage, client = setup({})) {
    const view = render(ui(client, storage))
    await flush()
    fireEvent.change(box(), { target: { value: CAPTION } })
    act(() =>
      useComposerStore
        .getState()
        .dropFiles('general', [new File(['meeting notes'], 'notes.txt', { type: 'text/plain' })]),
    )
    await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('ready'))
    return { view, client }
  }
  /** A reload: the page's memory is gone, the device store stays. */
  async function reload(view: { unmount(): void }, storage: Storage, client = setup({})) {
    view.unmount()
    reset()
    render(ui(client, storage))
    await flush()
    return client
  }

  describe('reload with a ready attachment', () => {
    it('sends the restored file with the caption', async () => {
      const storage = createMemoryStorage()
      const { view } = await draftWithReadyFile(storage)
      const client = await reload(view, storage)
      await waitFor(() => expect(chips()).toHaveLength(1))
      const send = vi.spyOn(client, 'sendMessage')
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      const sent = send.mock.calls[0]?.[0]
      expect(sent?.text).toBe(CAPTION)
      expect(sent?.attachments?.map((a) => a.name)).toEqual(['notes.txt'])
    })

    it('stores the reference only: no bytes of the file', async () => {
      const storage = createMemoryStorage()
      await draftWithReadyFile(storage)
      const all = JSON.stringify(await storage.all('drafts'))
      expect(all).toContain('notes.txt')
      expect(all).not.toContain('meeting notes')
    })
  })
})

// Issue 921: a reload kept the words of a reply draft but dropped the quote. The quoted message is stored beside the draft.
describe('reload keeps reply', () => {
  const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })
  beforeEach(reset)
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })
  const ui = (client: ReturnType<typeof setup>, storage: Storage) => (
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>
  )
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const flush = () => act(async () => {})

  async function draftReply(storage: Storage) {
    const view = render(ui(setup({}), storage))
    await flush()
    act(() =>
      useComposerStore.getState().setReplyTo('general', { id: 'm1', author: 'agent', excerpt: 'Which meeting?' }),
    )
    fireEvent.change(box(), { target: { value: 'The afternoon one' } })
    await flush()
    return view
  }
  async function reload(view: { unmount(): void }, storage: Storage) {
    view.unmount()
    reset()
    const client = setup({})
    render(ui(client, storage))
    await flush()
    return client
  }

  describe('reload with a reply draft', () => {
    it('sends the restored words still quoting the message', async () => {
      const storage = createMemoryStorage()
      const view = await draftReply(storage)
      const client = await reload(view, storage)
      await waitFor(() => expect(box().value).toBe('The afternoon one'))
      expect(screen.getByTestId('reply-bar').textContent).toContain('Which meeting?')
      const send = vi.spyOn(client, 'sendMessage')
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      expect(send.mock.calls[0]?.[0]?.replyTo).toBe('m1')
    })
  })
})

// The phone locks during an upload and iOS drops the page. The caption comes back; the photo must not vanish
describe('reload names unfinished', () => {
  const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })
  beforeEach(reset)
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })
  const CAPTION = 'Please check this contract'
  async function open(storage: Storage, client = setup({})) {
    const view = render(
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          <Composer threadId="general" placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
    await act(async () => {})
    return { view, client }
  }

  // ---- What comes back, and when it goes ----
  const chips = () => screen.queryAllByTestId('chip').map((c) => `${c.dataset.state} ${c.textContent}`)
  const flush = () => act(async () => {})
  const CUT = `error IMG_1.jpg${UNFINISHED_NOTE}`
  const photo = (name = 'IMG_1.jpg', type = 'image/jpeg') => new File(['x'], name, { type })
  const pick = (...files: File[]) => fireEvent.change(screen.getByTestId('pick-photos'), { target: { files } })
  /** A new page: nothing in memory. */
  async function restart(storage: Storage) {
    cleanup()
    resetComposer()
    const r = await open(storage)
    await flush()
    return r
  }
  const hang = (client: ReturnType<typeof setup>) =>
    vi.spyOn(client, 'uploadMedia').mockImplementation(() => new Promise(() => {}))
  async function cutOff(storage: Storage, ...files: File[]) {
    const { client } = await open(storage)
    hang(client)
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: CAPTION } })
    pick(...(files.length > 0 ? files : [photo()]))
    await waitFor(() => expect(chips()[0]).toContain('uploading'))
    fireEvent(window, new Event('pagehide'))
    await flush()
  }

  it('a send that fails gives the caption back, and the file is still named after a restart', async () => {
    const storage = createMemoryStorage()
    await cutOff(storage)
    const { client } = await restart(storage)
    vi.spyOn(client, 'sendMessage').mockRejectedValue(new Error('could not be queued'))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await screen.findByText("Couldn't send. Your message is still here.")
    await restart(storage)
    expect(chips()).toEqual([CUT])
  })

  // ---- Several files at once: they go up one by one, and the ones still waiting are named too ----
  const cut = (name: string) => `error ${name}${UNFINISHED_NOTE}`
  /** Every upload waits to be ended by hand, in the order the uploads began. */
  function byHand(client: ReturnType<typeof setup>) {
    const real = client.uploadMedia.bind(client)
    const began: { name: string; ok: () => void; fail: () => void }[] = []
    vi.spyOn(client, 'uploadMedia').mockImplementation(
      (file, opts) =>
        new Promise((yes, no) => {
          const name = opts?.name ?? ''
          opts?.signal?.addEventListener('abort', () => no(new Error('aborted')))
          began.push({ name, ok: () => yes(real(file, opts)), fail: () => no(new TypeError('Network error')) })
        }),
    )
    return began
  }
  const ABC = ['A.jpg', 'B.jpg', 'C.jpg']

  it.each([
    ['the first is uploading', [], ABC.map(cut)],
    ['the first is done', ['ok'], ['ready A.jpg', cut('B.jpg'), cut('C.jpg')]],
    ['the first failed', ['fail'], ABC.map(cut)],
    ['two are done', ['ok', 'ok'], ['ready A.jpg', 'ready B.jpg', cut('C.jpg')]],
  ] as const)('three files picked, cut off while %s: none is lost', async (_n, ends, want) => {
    const storage = createMemoryStorage()
    const { client } = await open(storage)
    const began = byHand(client)
    pick(...ABC.map((n) => photo(n)))
    for (const [i, end] of ends.entries()) {
      await waitFor(() => expect(began).toHaveLength(i + 1))
      began[i]?.[end]()
    }
    await waitFor(() => expect(began).toHaveLength(ends.length + 1))
    await flush()
    await restart(storage)
    expect(chips().sort()).toEqual([...want].sort())
  })

  // ---- The stored lists are read when a thread opens: whatever happens before that read ends, no file goes without a word ----
  describe('while the stored lists are still being read', () => {
    /** A store whose reads of one of general's lists wait while it is shut. */
    function gated(list: string) {
      const base = createMemoryStorage()
      let shut = false
      let waiting: (() => void)[] = []
      const storage: Storage = {
        ...base,
        get: (async (store: Parameters<Storage['get']>[0], key: string) => {
          if (key === `${list}:general` && shut) await new Promise<void>((r) => waiting.push(r))
          return base.get(store, key)
        }) as Storage['get'],
      }
      const release = async () => {
        shut = false
        for (const r of waiting) r()
        waiting = []
        await flush()
        await flush()
      }
      return { base, storage, release, shut: () => (shut = true) }
    }
    /** The app's one box: the thread changes under it without a remount. */
    function app(storage: Storage, client = setup({})) {
      const ui = (thread: string) => (
        <StorageProvider storage={storage}>
          <ClientProvider client={client}>
            <Composer threadId={thread} placeholder="Message" />
          </ClientProvider>
        </StorageProvider>
      )
      const view = render(ui('general'))
      const go = async (thread: string) => {
        view.rerender(ui(thread))
        await flush()
      }
      return { go, client }
    }
    const OLD_REF = {
      media_id: 'md_01ARZ3NDEKTSV4RRFFQ69G5FAW',
      kind: 'file',
      mime: 'application/pdf',
      name: 'old.pdf',
      size: 8,
      sha256: 'a'.repeat(64),
    }
    const seed = async (s: Storage) => {
      await s.put('drafts', 'refs:general', [OLD_REF])
      await s.put('drafts', 'refs-at:general', { [OLD_REF.media_id]: Date.now() })
      await s.put('drafts', 'lost:general', [{ key: 'k-old', name: 'cut.jpg', tab: 'gone' }])
    }

    it('a session that ends during the read names nothing afterwards', async () => {
      const g = gated('lost')
      await seed(g.base)
      g.shut()
      const a = app(g.storage)
      hang(a.client)
      pick(photo())
      await a.go('reports')
      act(() => resetComposer())
      await g.base.clear('drafts')
      await g.release()
      expect(useComposerStore.getState().chips.general ?? []).toEqual([])
      expect(await g.base.get('drafts', 'lost:general')).toBeUndefined()
    })
  })
})
