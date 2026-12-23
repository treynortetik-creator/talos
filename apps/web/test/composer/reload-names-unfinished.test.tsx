// The phone locks during an upload and iOS drops the page. The caption comes back; the photo must not vanish
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { UNFINISHED_NOTE } from '../../src/features/composer/useChipRefs.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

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
async function scenario(upload: 'done' | 'running' | 'failed') {
  const storage = createMemoryStorage()
  const first = await open(storage)
  if (upload === 'running') vi.spyOn(first.client, 'uploadMedia').mockImplementation(() => new Promise(() => {}))
  if (upload === 'failed') vi.spyOn(first.client, 'uploadMedia').mockRejectedValue(new TypeError('Network error'))
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: CAPTION } })
  fireEvent.change(screen.getByTestId('pick-photos'), {
    target: { files: [new File(['x'], 'IMG_1.jpg', { type: 'image/jpeg' })] },
  })
  const want = { done: 'ready', running: 'uploading', failed: 'error' }[upload]
  await waitFor(() => expect(screen.getByTestId('chip').dataset.state).toBe(want))
  fireEvent(window, new Event('pagehide'))
  await act(async () => {})
  first.view.unmount()
  reset()
  const { client } = await open(storage)
  const send = vi.spyOn(client, 'sendMessage')
  await waitFor(() => expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe(CAPTION))
  await act(async () => {})
  const shown = (document.body.textContent ?? '').includes('IMG_1.jpg')
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await act(async () => {})
  return { shown, sent: send.mock.calls.map(([m]) => m.attachments?.length ?? 0) }
}
it('control: a finished upload comes back and goes with the caption', async () => {
  expect(await scenario('done')).toEqual({ shown: true, sent: [1] })
})
it('a failed upload is named when the caption comes back', async () => {
  expect(await scenario('failed')).not.toEqual({ shown: false, sent: [0] }) // [0] = one message with no file
})

// ---- What comes back, and when it goes ----
const chips = () => screen.queryAllByTestId('chip').map((c) => `${c.dataset.state} ${c.textContent}`)
const flush = () => act(async () => {})
const CUT = `error IMG_1.jpg${UNFINISHED_NOTE}`
const photo = (name = 'IMG_1.jpg', type = 'image/jpeg') => new File(['x'], name, { type })
const pick = (...files: File[]) => fireEvent.change(screen.getByTestId('pick-photos'), { target: { files } })
const lostNames = async (storage: Storage) =>
  ((await storage.get<{ name: string }[]>('drafts', 'lost:general')) ?? []).map((e) => e.name)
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

it('it says what to do, offers no Retry, and is named again after a second restart', async () => {
  const storage = createMemoryStorage()
  await cutOff(storage)
  await restart(storage)
  expect(chips()).toEqual([CUT])
  expect(screen.queryByTestId('chip-retry')).toBeNull()
  await restart(storage)
  expect(chips()).toEqual([CUT])
})

it('Send says the file did not go, and a restart after that does not bring it up again', async () => {
  const storage = createMemoryStorage()
  await cutOff(storage)
  await restart(storage)
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await flush()
  expect(screen.getByText(/A file didn't upload and was not sent/)).toBeTruthy()
  expect(chips()).toEqual([CUT])
  await restart(storage)
  expect(chips()).toEqual([])
})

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

it('Remove drops it for good', async () => {
  const storage = createMemoryStorage()
  await cutOff(storage)
  await restart(storage)
  fireEvent.click(screen.getByRole('button', { name: 'Remove IMG_1.jpg' }))
  await restart(storage)
  expect(chips()).toEqual([])
})

it('a file whose upload starts after the thread was left is named too', async () => {
  const storage = createMemoryStorage()
  const { client, view } = await open(storage)
  let failFirst: (e: Error) => void = () => {}
  vi.spyOn(client, 'uploadMedia')
    .mockReturnValueOnce(new Promise((_, no) => (failFirst = no)))
    .mockReturnValue(new Promise(() => {}))
  pick(photo(), photo('IMG_2.jpg'))
  await waitFor(() => expect(chips()).toHaveLength(2))
  view.unmount()
  failFirst(new TypeError('Network error'))
  await flush()
  expect(await lostNames(storage)).toEqual(['IMG_1.jpg', 'IMG_2.jpg'])
  await restart(storage)
  expect(chips()).toEqual([CUT, `error IMG_2.jpg${UNFINISHED_NOTE}`])
})

it('an upload that ends while the thread is closed comes back ready, and only once', async () => {
  const storage = createMemoryStorage()
  const { client, view } = await open(storage)
  const real = client.uploadMedia.bind(client)
  let go: () => void = () => {}
  const gate = new Promise<void>((r) => (go = r))
  vi.spyOn(client, 'uploadMedia').mockImplementation(async (...a) => {
    await gate
    return real(...a)
  })
  pick(photo())
  await waitFor(() => expect(chips()).toHaveLength(1))
  view.unmount()
  go()
  await waitFor(() => expect(useComposerStore.getState().chips.general?.[0]?.state).toBe('ready'))
  await restart(storage)
  expect(chips()).toEqual(['ready IMG_1.jpg'])
})

it('a long text sent as a file is not named: its words come back into the box', async () => {
  const storage = createMemoryStorage()
  await open(storage)
  act(() =>
    useComposerStore
      .getState()
      .setChips('general', [{ key: 'k', name: 'message.txt', state: 'uploading', fromText: 'words' }]),
  )
  expect(await lostNames(storage)).toEqual([])
})

it('the end of a session leaves no file name behind', async () => {
  const storage = createMemoryStorage()
  await cutOff(storage)
  expect(await lostNames(storage)).toEqual(['IMG_1.jpg'])
  await act(async () => resetComposer())
  expect(await lostNames(storage)).toEqual([])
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

it('the end of a session stops the waiting files, and names none of them', async () => {
  const storage = createMemoryStorage()
  const { client } = await open(storage)
  const began = byHand(client)
  pick(...ABC.map((n) => photo(n)))
  await waitFor(() => expect(began).toHaveLength(1))
  await act(async () => resetComposer())
  began[0]?.ok()
  await flush()
  expect(began).toHaveLength(1)
  expect(chips()).toEqual([])
  expect(await lostNames(storage)).toEqual([])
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

  it('leaving the thread before the read ends: the file is named after a restart', async () => {
    const g = gated('refs')
    g.shut()
    const { client, view } = await open(g.storage)
    hang(client)
    pick(photo())
    await waitFor(() => expect(chips()).toHaveLength(1))
    view.unmount()
    await g.release()
    await restart(g.base)
    expect(chips()).toEqual([CUT])
  })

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
