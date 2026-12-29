import type { AttachmentRefT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { removeChip, resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { UPLOAD_STALL_MS } from '../../src/lib/uploadStall.ts'
import { setup } from '../cards/helpers.tsx'

// Photos from the camera or the photo library are made smaller on the device before they are uploaded; files, small
// pictures and anything that cannot be made smaller go up exactly as they were picked.
describe('photo shrink', () => {
  let drawn: boolean
  const decodesTo = (width: number, height: number) => {
    const decode = vi.fn(async () => ({ width, height, close: () => {} }))
    vi.stubGlobal('createImageBitmap', decode)
    return decode
  }

  beforeEach(() => {
    localStorage.clear()
    useComposerStore.setState(useComposerStore.getInitialState(), true)
    drawn = false
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          drawImage: () => {},
          fillRect: () => {},
          getImageData: () => ({ data: new Uint8ClampedArray(64).fill(255) }),
        }) as never,
    )
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done, type) => {
      drawn = true
      done(new Blob([new Uint8Array(900_000)], { type: type ?? 'image/jpeg' }))
    })
  })
  afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const picture = (name: string, type: string, size = 5_000_000) => new File([new Uint8Array(size)], name, { type })
  function mount() {
    const client = setup({})
    const up = vi.spyOn(client, 'uploadMedia')
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <Composer threadId="t1" placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
    return up
  }
  const pick = (file: File, input = 'pick-photos') =>
    fireEvent.change(screen.getByTestId(input), { target: { files: [file] } })
  /** The one file that went up. */
  async function uploaded(up: ReturnType<typeof mount>) {
    await waitFor(() => expect(up).toHaveBeenCalledTimes(1))
    const [blob, meta] = up.mock.calls[0] as [File, { name: string }]
    return { blob, name: meta.name }
  }

  describe('a picked photo', () => {
    it('in HEIC becomes a JPEG with a matching name, even when it is already small', async () => {
      decodesTo(4032, 3024)
      const up = mount()
      pick(picture('IMG_2.HEIC', 'image/heic', 1_000_000))
      const { blob, name } = await uploaded(up)
      expect(blob.type).toBe('image/jpeg')
      expect(name).toBe('IMG_2.jpg')
      await waitFor(() => expect(screen.getByText('IMG_2.jpg')).toBeTruthy())
    })

    it('is not uploaded when the owner signs out while it is getting ready', async () => {
      let finish: (v: unknown) => void = () => {}
      vi.stubGlobal('createImageBitmap', () => new Promise((resolve) => (finish = resolve)))
      const up = mount()
      pick(picture('IMG_3.jpg', 'image/jpeg'))
      resetComposer()
      finish({ width: 4032, height: 3024, close: () => {} })
      await waitFor(() => expect(drawn).toBe(true))
      await new Promise((r) => setTimeout(r, 0))
      expect(up).not.toHaveBeenCalled()
    })
  })
})

// An attachment upload that never answers must not lock the message box (the owner, 2026-11-20 03:22: text and a photo in
// the box, no Send, Enter did nothing, a reload fixed it). An upload with no progress for UPLOAD_STALL_MS gives up: the chip
// says it could not upload and offers Retry and Remove, and the words can be sent. While an upload runs, Enter and Send say
// why nothing is sent yet instead of doing nothing.
describe('upload stall', () => {
  beforeEach(() => {
    useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} })
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  const mount = (client = setup({})) =>
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <Composer threadId="general" placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const send = () => screen.getByRole('button', { name: 'Send' })
  const chipState = () => screen.getByTestId('chip').getAttribute('data-state')
  const attach = (name = 'photo.png') => {
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File([new Uint8Array(2048)], name, { type: 'image/png' })
    fireEvent.change(input, { target: { files: [file] } })
  }
  const ref = {
    media_id: 'md_1',
    kind: 'image',
    role: 'attachment',
    mime: 'image/png',
    name: 'photo.png',
    size: 2048,
    sha256: '0'.repeat(64),
  } as AttachmentRefT
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

  describe('an upload that never answers', () => {
    it('gives up after the stall time: the chip says so with Retry, and the words can be sent', async () => {
      const client = setup({})
      // never answers, and ignores its abort signal
      vi.spyOn(client, 'uploadMedia').mockImplementation(() => new Promise<AttachmentRefT>(() => {}))
      const sent = vi.spyOn(client, 'sendMessage')
      mount(client)
      fireEvent.change(box(), { target: { value: 'look at this' } })
      attach()
      await advance(10)
      expect(chipState()).toBe('uploading')
      expect(send().getAttribute('aria-disabled')).toBe('true')
      await advance(UPLOAD_STALL_MS + 100)
      expect(chipState()).toBe('error')
      expect(screen.getByTestId('chip-status').textContent).toMatch(/no answer/i)
      expect(screen.getByTestId('chip-retry')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Remove photo.png' })).toBeTruthy()
      // the box is not locked: Send is on and sends the words (the failed photo stays, with its line)
      expect(send().getAttribute('aria-disabled')).toBeNull()
      fireEvent.keyDown(box(), { key: 'Enter' })
      await advance(10)
      expect(sent).toHaveBeenCalledTimes(1)
    })

    it('an upload that keeps making progress is not cut off, however long it takes', async () => {
      const client = setup({})
      let progress: ((f: number) => void) | undefined
      let done: ((r: AttachmentRefT) => void) | undefined
      vi.spyOn(client, 'uploadMedia').mockImplementation(
        (_b, meta) =>
          new Promise<AttachmentRefT>((resolve) => {
            progress = meta.onProgress
            done = resolve
          }),
      )
      mount(client)
      attach()
      for (let i = 1; i <= 5; i++) {
        await advance(UPLOAD_STALL_MS - 1000)
        act(() => progress?.(i / 10))
      }
      expect(chipState()).toBe('uploading')
      act(() => done?.(ref))
      await advance(10)
      expect(chipState()).toBe('ready')
    })
  })
})

// A file dropped into a thread before its stored attachment list has loaded wipes the stored attachment.
describe('drop before refs load', () => {
  const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })
  beforeEach(reset)
  afterEach(cleanup)
  const ui = (client: ReturnType<typeof setup>, storage: Storage) => (
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>
  )
  const chips = () => screen.queryAllByTestId('chip')

  it('keeps a saved ready attachment when a screenshot is dropped in as the page opens', async () => {
    const storage = createMemoryStorage()
    // Before the reload: notes.txt attached and ready.
    const v = render(ui(setup({}), storage))
    await act(async () => {})
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'See attached' } })
    act(() =>
      useComposerStore.getState().dropFiles('general', [new File(['notes'], 'notes.txt', { type: 'text/plain' })]),
    )
    await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('ready'))
    v.unmount()
    reset()
    // Reload; the Mac app drops a screenshot into the thread (capture_drop) as it opens.
    useComposerStore
      .getState()
      .dropFiles('general', [new File(['png'], 'Screenshot.png', { type: 'image/png' })], { focus: true })
    render(ui(setup({}), storage))
    await waitFor(() => expect(chips().length).toBeGreaterThan(0))
    await waitFor(() => expect(chips().every((c) => c.getAttribute('data-state') === 'ready')).toBe(true))
    await act(async () => {})
    const names = chips().map((c) => c.textContent ?? '')
    expect(names.some((n) => n.includes('Screenshot.png'))).toBe(true)
    expect(names.some((n) => n.includes('notes.txt'))).toBe(true) // fails: the stored attachment is gone
    const stored = (await storage.get<{ name: string }[]>('drafts', 'refs:general')) ?? []
    expect(stored.map((r) => r.name)).toContain('notes.txt')
  })

  // A file sent or removed while the stored list is still being read must not come back when the read ends.
  const REF_X = {
    media_id: 'md_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    kind: 'file',
    role: 'attachment',
    mime: 'text/plain',
    name: 'x.txt',
    size: 5,
    sha256: 'a'.repeat(64),
  }
  const inMemory = [
    // biome-ignore lint/suspicious/noExplicitAny: a plain ref
    { key: 'kx', name: 'x.txt', state: 'ready' as const, ref: REF_X as any, progress: 1 },
    { key: 'ke', name: 'e.txt', state: 'error' as const, note: 'failed' },
  ]
  const heldStorage = async () => {
    const storage = createMemoryStorage()
    await storage.put('drafts', 'refs:general', [REF_X])
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const get = storage.get.bind(storage)
    const held: Storage = {
      ...storage,
      get: (async (...a: Parameters<Storage['get']>) => {
        await gate
        return get(...a)
      }) as Storage['get'],
    }
    return { storage: held, base: storage, release }
  }

  it.each([
    ['sent', () => useComposerStore.getState().setChips('general', [inMemory[1] as never])],
    ['removed', () => removeChip('general', 'kx')],
  ])('a file %s while the stored list is being read does not come back', async (_n, leave) => {
    const { storage, base, release } = await heldStorage()
    useComposerStore.getState().setChips('general', inMemory as never)
    const v = render(ui(setup({}), storage))
    await act(async () => {})
    act(() => leave())
    await act(async () => release())
    await act(async () => {})
    await act(async () => {})
    const names = chips().map((c) => c.textContent ?? '')
    expect(names.some((n) => n.includes('x.txt'))).toBe(false)
    expect(names.some((n) => n.includes('e.txt'))).toBe(true)
    // storage no longer lists it either: a reload (memory cleared, new mount) does not bring it back
    const stored = (await base.get<{ media_id: string }[]>('drafts', 'refs:general')) ?? []
    expect(stored.map((r) => r.media_id)).not.toContain(REF_X.media_id)
    v.unmount()
    reset()
    render(ui(setup({}), base))
    await act(async () => {})
    await act(async () => {})
    expect(chips().some((c) => (c.textContent ?? '').includes('x.txt'))).toBe(false)
  })
})
