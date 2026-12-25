import type { AttachmentRefT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import {
  answerWaitMs,
  PREPARE_MAX_MS,
  removeChip,
  resetComposer,
  UPLOAD_STALL_MS,
  useComposerStore,
} from '../../src/features/composer/composerStore.ts'
import { AppearanceSection } from '../../src/features/settings/sections.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

// Photos from the camera or the photo library are made smaller on the device before they are uploaded; files, small
// pictures and anything that cannot be made smaller go up exactly as they were picked.
describe('photo shrink', () => {
  const g = globalThis as unknown as Record<string, unknown>
  const realUa = navigator.userAgent
  /** What the fake canvas gives back: bytes for a drawn size and quality, and the alpha of every pixel. */
  let encodedBytes: (width: number, height: number, quality: number) => number
  let alpha: number
  let drawn: { width: number; height: number; quality: number }[]
  const decodesTo = (width: number, height: number) => {
    const decode = vi.fn(async () => ({ width, height, close: () => {} }))
    vi.stubGlobal('createImageBitmap', decode)
    return decode
  }

  beforeEach(() => {
    localStorage.clear()
    useComposerStore.setState(useComposerStore.getInitialState(), true)
    encodedBytes = () => 900_000
    alpha = 255
    drawn = []
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          drawImage: () => {},
          fillRect: () => {},
          getImageData: () => ({ data: new Uint8ClampedArray(64).fill(alpha) }),
        }) as never,
    )
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
      this: HTMLCanvasElement,
      done,
      type,
      quality,
    ) {
      drawn.push({ width: this.width, height: this.height, quality: quality as number })
      done(
        new Blob([new Uint8Array(encodedBytes(this.width, this.height, quality as number))], { type: type as string }),
      )
    })
  })
  afterEach(() => {
    cleanup()
    localStorage.clear()
    delete g.Capacitor
    Object.defineProperty(navigator, 'userAgent', { value: realUa, configurable: true })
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
    it.each(['pick-photos', 'pick-camera'])('from %s goes up smaller, under the limit', async (input) => {
      decodesTo(4032, 3024)
      encodedBytes = (_w, _h, q) => (q > 0.8 ? 2_000_000 : 1_200_000)
      const up = mount()
      pick(picture('IMG_1.jpg', 'image/jpeg'), input)
      const { blob, name } = await uploaded(up)
      expect(blob.size).toBe(1_200_000)
      expect(blob.type).toBe('image/jpeg')
      expect(name).toBe('IMG_1.jpg')
      expect(drawn.at(-1)).toMatchObject({ width: 2560, height: 1920 })
    })

    it('in HEIC becomes a JPEG with a matching name, even when it is already small', async () => {
      decodesTo(4032, 3024)
      const up = mount()
      pick(picture('IMG_2.HEIC', 'image/heic', 1_000_000))
      const { blob, name } = await uploaded(up)
      expect(blob.type).toBe('image/jpeg')
      expect(name).toBe('IMG_2.jpg')
      await waitFor(() => expect(screen.getByText('IMG_2.jpg')).toBeTruthy())
    })

    it('says it is getting ready, holds Send, and Remove cancels it', async () => {
      let finish: (v: unknown) => void = () => {}
      vi.stubGlobal('createImageBitmap', () => new Promise((resolve) => (finish = resolve)))
      const up = mount()
      pick(picture('IMG_3.jpg', 'image/jpeg'))
      expect(screen.getByTestId('chip-status').textContent).toBe('Getting ready…')
      expect(screen.getByRole('button', { name: 'Send' }).getAttribute('aria-disabled')).toBe('true')
      fireEvent.click(screen.getByRole('button', { name: 'Cancel upload of IMG_3.jpg' }))
      finish({ width: 4032, height: 3024, close: () => {} })
      await waitFor(() => expect(drawn.length).toBeGreaterThan(0))
      await new Promise((r) => setTimeout(r, 0))
      expect(up).not.toHaveBeenCalled()
    })

    it('is not uploaded when the owner signs out while it is getting ready', async () => {
      let finish: (v: unknown) => void = () => {}
      vi.stubGlobal('createImageBitmap', () => new Promise((resolve) => (finish = resolve)))
      const up = mount()
      pick(picture('IMG_3.jpg', 'image/jpeg'))
      resetComposer()
      finish({ width: 4032, height: 3024, close: () => {} })
      await waitFor(() => expect(drawn.length).toBeGreaterThan(0))
      await new Promise((r) => setTimeout(r, 0))
      expect(up).not.toHaveBeenCalled()
    })
  })

  describe('goes up as it was picked', () => {
    const untouched = async (file: File, input?: string) => {
      const up = mount()
      pick(file, input)
      const sent = await uploaded(up)
      expect(sent.blob).toBe(file)
      expect(sent.name).toBe(file.name)
    }
    it('a photo chosen through Files', async () => {
      decodesTo(4032, 3024)
      await untouched(picture('scan.jpg', 'image/jpeg'), 'pick-files')
    })
    it('a photo the browser cannot open', async () => {
      vi.stubGlobal('createImageBitmap', () => Promise.reject(new Error('cannot decode')))
      await untouched(picture('IMG_4.heic', 'image/heic'))
    })
    it('a photo whose preparation never ends, after a wait', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      vi.stubGlobal('createImageBitmap', () => new Promise(() => {}))
      const up = mount()
      const file = picture('IMG_6.jpg', 'image/jpeg')
      pick(file)
      await vi.advanceTimersByTimeAsync(PREPARE_MAX_MS + 100)
      expect((await uploaded(up)).blob).toBe(file)
    })
    it('any photo, once "Send photos at original size" is on in Settings', async () => {
      decodesTo(4032, 3024)
      renderWith(<AppearanceSection readOnly={false} />, setup({}))
      fireEvent.click(screen.getByRole('switch', { name: 'Send photos at original size' }))
      cleanup()
      await untouched(picture('IMG_7.jpg', 'image/jpeg'))
    })
  })

  describe('on iPhone', () => {
    it.each([
      ['photos', 900_000],
      ['camera', 900_000],
      ['files', 2_000_000],
    ])('in the app, a pick from %s uploads %i bytes', async (which, size) => {
      decodesTo(4032, 3024)
      const answer = () =>
        Promise.resolve({ files: [{ name: 'a.jpg', mime: 'image/jpeg', base64: btoa('x'.repeat(2_000_000)) }] })
      const picker = { pickPhotos: answer, takePhoto: answer, pickFiles: answer }
      g.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosPicker: picker } }
      const up = mount()
      const attach = screen.getByRole('button', { name: 'Attach' })
      fireEvent.pointerDown(attach, { button: 0, ctrlKey: false })
      fireEvent.click(attach)
      fireEvent.click(screen.getByTestId(`attach-${which}`))
      expect((await uploaded(up)).blob.size).toBe(size)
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

    it('at 100% the answer gets longer: bytes the phone has handed over may still be on their way on a slow uplink', async () => {
      const client = setup({})
      let progress: ((f: number) => void) | undefined
      vi.spyOn(client, 'uploadMedia').mockImplementation(
        (_b, meta) =>
          new Promise<AttachmentRefT>(() => {
            progress = meta.onProgress
          }),
      )
      mount(client)
      const input = document.querySelector('input[type="file"]') as HTMLInputElement
      const big = new File([new Uint8Array(4 * 1024 * 1024)], 'big.png', { type: 'image/png' })
      fireEvent.change(input, { target: { files: [big] } })
      await advance(10)
      act(() => progress?.(1))
      await advance(UPLOAD_STALL_MS * 2)
      expect(chipState()).toBe('uploading') // still within the answer's allowance for 4 MB
      await advance(answerWaitMs(big.size))
      expect(chipState()).toBe('error') // but not forever
    })

    it('a retry after a stall starts a fresh wait, and can succeed', async () => {
      const client = setup({})
      const up = vi.spyOn(client, 'uploadMedia').mockImplementationOnce(() => new Promise<AttachmentRefT>(() => {}))
      up.mockResolvedValueOnce(ref)
      mount(client)
      attach()
      await advance(UPLOAD_STALL_MS + 100)
      expect(chipState()).toBe('error')
      fireEvent.click(screen.getByTestId('chip-retry'))
      await advance(10)
      expect(chipState()).toBe('ready')
    })
  })

  describe('while an upload runs', () => {
    it('Enter says it is waiting for the upload and sends nothing', async () => {
      const client = setup({})
      vi.spyOn(client, 'uploadMedia').mockImplementation(() => new Promise<AttachmentRefT>(() => {}))
      const sent = vi.spyOn(client, 'sendMessage')
      mount(client)
      fireEvent.change(box(), { target: { value: 'with a photo' } })
      attach()
      await advance(10)
      fireEvent.keyDown(box(), { key: 'Enter' })
      await advance(10)
      expect(sent).not.toHaveBeenCalled()
      expect(screen.getByTestId('composer-note').textContent).toMatch(/waiting for the upload/i)
      expect(box().value).toBe('with a photo')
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

  it('does not show a stored attachment twice when the chip in memory holds the same ref with its keys in another order', async () => {
    const storage = createMemoryStorage()
    const ref = {
      media_id: 'md_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      kind: 'file',
      role: 'attachment',
      mime: 'text/plain',
      name: 'notes.txt',
      size: 5,
      sha256: 'a'.repeat(64),
    }
    await storage.put('drafts', 'refs:general', [ref])
    const reordered = Object.fromEntries(Object.entries(ref).reverse())
    useComposerStore.getState().setChips('general', [
      // biome-ignore lint/suspicious/noExplicitAny: a ref rebuilt in another key order
      { key: 'k1', name: 'notes.txt', state: 'ready', ref: reordered as any, progress: 1 },
    ])
    render(ui(setup({}), storage))
    await act(async () => {})
    await act(async () => {})
    expect(
      chips()
        .map((c) => c.textContent ?? '')
        .filter((n) => n.includes('notes.txt')),
    ).toHaveLength(1)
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
