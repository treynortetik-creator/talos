import { type AttachmentRefT, MAX_MESSAGE_ATTACHMENTS } from '@talos-app/protocol'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { type Chip, resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { DropZone } from '../../src/features/composer/DropZone.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { HttpError } from '../../src/lib/http.ts'
import { MAX_MESSAGE_CHARS } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

// what one test leaves in the composer never reaches the next
beforeEach(resetComposer)

// The + menu closes the moment a choice is made, a file is picked or the picker is cancelled, and typing can continue.
describe('attach menu', () => {
  // chips are kept per thread outside the component now, so one test's attachments must not leak into the next
  afterEach(() => {
    cleanup()
    useComposerStore.setState({ chips: {} })
  })

  function mount() {
    const client = setup({})
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <Composer threadId="t1" placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
    return client
  }
  const openMenu = () => {
    const trigger = screen.getByRole('button', { name: 'Attach' })
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
    fireEvent.click(trigger)
  }
  const photoInput = () => screen.getByTestId('pick-photos') as HTMLInputElement
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const menuIsOpen = () => screen.queryByTestId('attach-photos') !== null

  describe('+ menu', () => {
    it('stays closed after a photo is picked, attaches it, and hands focus back to the box', async () => {
      const client = mount()
      const up = vi.spyOn(client, 'uploadMedia')
      openMenu()
      fireEvent.click(screen.getByTestId('attach-photos'))
      fireEvent.change(photoInput(), { target: { files: [new File(['x'], 'IMG_8114.png', { type: 'image/png' })] } })
      await waitFor(() => expect(up).toHaveBeenCalledTimes(1))
      expect(screen.getByText('IMG_8114.png')).toBeTruthy()
      expect(menuIsOpen()).toBe(false)
      expect(document.activeElement).toBe(box())
    })
  })

  describe('+ menu per platform', () => {
    const g = globalThis as unknown as Record<string, unknown>
    const realUa = navigator.userAgent
    const setUa = (ua: string) => Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true })
    afterEach(() => {
      delete g.Capacitor
      delete (window as unknown as Record<string, unknown>).matchMedia
      setUa(realUa)
      vi.restoreAllMocks()
    })
    const shell = (picker: Record<string, unknown>) => {
      g.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosPicker: picker } }
    }

    it('in the iPhone app, a missing camera shows the message and attaches nothing', async () => {
      shell({
        pickPhotos: vi.fn(),
        pickFiles: vi.fn(),
        takePhoto: () => Promise.reject({ message: 'This device has no camera.' }),
      })
      const client = mount()
      const up = vi.spyOn(client, 'uploadMedia')
      openMenu()
      fireEvent.click(screen.getByTestId('attach-camera'))
      expect(await screen.findByText(/no camera/)).toBeTruthy()
      expect(up).not.toHaveBeenCalled()
    })

    it('in iPhone Safari, + opens the one plain input directly', () => {
      setUa('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1')
      ;(window as unknown as Record<string, unknown>).matchMedia = () => ({ matches: true })
      mount()
      const files = screen.getByTestId('pick-files') as HTMLInputElement
      expect(files.getAttribute('accept')).toBeNull()
      expect(files.multiple).toBe(true)
      const click = vi.spyOn(files, 'click')
      fireEvent.click(screen.getByRole('button', { name: 'Attach' }))
      expect(click).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('dialog', { name: 'Composer actions' })).toBeNull()
    })
  })
})

// A message carries at most MAX_MESSAGE_ATTACHMENTS files and the relay refuses one with more, so the composer stops at that
// many BEFORE anything uploads, says how many were left out, and Send never carries more.
describe('attachment limit', () => {
  const MAX = MAX_MESSAGE_ATTACHMENTS
  const fits = `Only ${MAX} files fit in one message.`

  beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
  afterEach(cleanup)

  const files = (n: number, type = 'text/plain') =>
    Array.from({ length: n }, (_, i) => new File(['x'], `f${i}.${type === 'text/plain' ? 'txt' : 'png'}`, { type }))
  const readyChip = (i: number): Chip => ({
    key: `k${i}`,
    name: `old${i}.txt`,
    state: 'ready',
    ref: {
      media_id: `md_old${i}`,
      kind: 'file',
      role: 'attachment',
      mime: 'text/plain',
      name: `old${i}.txt`,
      size: 1,
      sha256: '0'.repeat(64),
    },
  })
  const preload = (n: number) =>
    act(() => useComposerStore.setState({ chips: { general: Array.from({ length: n }, (_, i) => readyChip(i)) } }))

  function mount(client = setup({})) {
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <DropZone threadId="general" data-testid="zone">
            <Composer threadId="general" placeholder="Message" />
          </DropZone>
        </ClientProvider>
      </StorageProvider>,
    )
    return client
  }
  const chipCount = () => screen.queryAllByTestId('chip').length
  /** Every alert line showing, trimmed (the too-long bar is one too). */
  const alerts = () => screen.queryAllByRole('alert').map((a) => (a.textContent ?? '').trim())
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement

  describe('the file limit of one message', () => {
    it('picking one past it adds up to the limit, uploads only those, and says how many were left out', async () => {
      const client = mount()
      const up = vi.spyOn(client, 'uploadMedia')
      fireEvent.change(screen.getByTestId('pick-files'), { target: { files: files(MAX + 1) } })
      await waitFor(() => expect(alerts()).toContain(`${fits} 1 was not added.`))
      await waitFor(() => expect(chipCount()).toBe(MAX))
      // every file shows before the first upload begins: the uploads are over when each one is ready
      await waitFor(() => expect(screen.getAllByTestId('chip').every((c) => c.dataset.state === 'ready')).toBe(true))
      expect(up).toHaveBeenCalledTimes(MAX)
    })

    it('"Send as a text file" counts too: with the limit reached nothing uploads and the words stay in the box', async () => {
      const client = mount()
      const up = vi.spyOn(client, 'uploadMedia')
      preload(MAX)
      fireEvent.change(box(), { target: { value: 'x'.repeat(MAX_MESSAGE_CHARS + 1) } })
      fireEvent.click(screen.getByTestId('send-as-file'))
      await waitFor(() => expect(alerts()).toContain(`${fits} 1 was not added.`))
      expect(up).not.toHaveBeenCalled()
      expect(box().value.length).toBe(MAX_MESSAGE_CHARS + 1)
      expect(chipCount()).toBe(MAX)
    })

    it('Send never carries more than the limit, whatever put the files there', async () => {
      const client = mount()
      const send = vi.spyOn(client, 'sendMessage')
      preload(MAX + 1) // for instance the files of a failed message taken back with Edit, on top of those already added
      fireEvent.change(box(), { target: { value: 'hello' } })
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(alerts()).toContain(`${fits} Remove 1 to send.`))
      expect(send).not.toHaveBeenCalled()
      expect(box().value).toBe('hello')
      expect(chipCount()).toBe(MAX + 1)
    })
  })
})

// Package C (D5, D31): a paste over the message cap is stopped in the box and offered as a text file; attachment chips
// live per thread (a thread switch keeps them), show percent, cancel an upload in flight and retry a failed one.
describe('big paste and chips', () => {
  beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
  afterEach(cleanup)

  const mount = (threadId: string, client = setup({}), storage = createMemoryStorage()) =>
    render(
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          <Composer threadId={threadId} placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const paste = (n: number) => fireEvent.change(box(), { target: { value: 'x'.repeat(n) } })
  const ref = (name: string): AttachmentRefT =>
    ({
      media_id: `md_${name}`,
      kind: 'file',
      role: 'attachment',
      mime: 'text/plain',
      name,
      size: 1,
      sha256: '0'.repeat(64),
    }) as AttachmentRefT

  describe('D5 big paste', () => {
    it('over the cap: says so, sends nothing, keeps the text', async () => {
      const client = setup({})
      const send = vi.spyOn(client, 'sendMessage')
      mount('general', client)
      paste(MAX_MESSAGE_CHARS + 1)
      expect(screen.getByTestId('too-long').textContent).toContain('32,001')
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      fireEvent.keyDown(box(), { key: 'Enter' })
      await new Promise((r) => setTimeout(r, 30))
      expect(send).not.toHaveBeenCalled()
      expect(box().value.length).toBe(MAX_MESSAGE_CHARS + 1)
    })

    it('"Send as a text file" uploads message.txt with the full text, then clears the box', async () => {
      const client = setup({})
      const up = vi.spyOn(client, 'uploadMedia')
      mount('general', client)
      paste(300_000)
      fireEvent.click(screen.getByTestId('send-as-file'))
      await waitFor(() => expect(up).toHaveBeenCalledTimes(1))
      const file = up.mock.calls[0]?.[0] as File
      expect(file.name).toBe('message.txt')
      expect(file.size).toBe(300_000)
      await waitFor(() => expect(box().value).toBe(''))
      expect(screen.queryByTestId('too-long')).toBeNull()
      // the file is ready to go: Send (always shown) turns on
      await waitFor(() => expect(screen.getByRole('button', { name: 'Send' }).getAttribute('aria-disabled')).toBeNull())
    })

    it('if that upload fails, the text is NOT cleared', async () => {
      const client = setup({})
      vi.spyOn(client, 'uploadMedia').mockRejectedValue(new Error('down'))
      mount('general', client)
      paste(40_000)
      fireEvent.click(screen.getByTestId('send-as-file'))
      await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('error'))
      expect(box().value.length).toBe(40_000)
    })

    it('a client that refuses (too_large) gives the words back with the reason', async () => {
      const { TalosClientError } = await import('../../src/lib/client.ts')
      const client = setup({})
      vi.spyOn(client, 'sendMessage').mockRejectedValue(new TalosClientError('too_large', 'Nope, too long.'))
      mount('general', client)
      fireEvent.change(box(), { target: { value: 'hello' } })
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Nope, too long.'))
      expect(box().value).toBe('hello')
    })
  })

  describe('D31 attachment chips', () => {
    it('survive leaving the thread and coming back', async () => {
      const client = setup({})
      vi.spyOn(client, 'uploadMedia').mockImplementation(async (_b, m) => ref(m.name))
      const first = mount('general', client)
      fireEvent.change(screen.getByTestId('pick-files'), {
        target: { files: [new File(['hi'], 'notes.txt', { type: 'text/plain' })] },
      })
      await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('ready'))
      first.unmount()
      mount('errands', client)
      expect(screen.queryByTestId('chip')).toBeNull() // another thread has its own
      cleanup()
      mount('general', client)
      expect(screen.getByText('notes.txt')).toBeTruthy()
    })

    it('an upload that finishes while the owner is in another thread still lands in its own thread', async () => {
      const client = setup({})
      let done: (r: AttachmentRefT) => void = () => {}
      vi.spyOn(client, 'uploadMedia').mockImplementation(() => new Promise((r) => (done = r)))
      const first = mount('general', client)
      fireEvent.change(screen.getByTestId('pick-files'), { target: { files: [new File(['hi'], 'slow.txt')] } })
      await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('uploading'))
      first.unmount()
      mount('errands', client)
      done(ref('slow.txt'))
      await new Promise((r) => setTimeout(r, 20))
      expect(screen.queryByTestId('chip')).toBeNull()
      expect(useComposerStore.getState().chips.general?.[0]?.state).toBe('ready')
      expect(useComposerStore.getState().chips.errands ?? []).toHaveLength(0)
    })

    it('Cancel aborts the request in flight and drops the chip', async () => {
      const client = setup({})
      let signal: AbortSignal | undefined
      vi.spyOn(client, 'uploadMedia').mockImplementation((_b, m) => {
        signal = m.signal
        return new Promise(() => {})
      })
      mount('general', client)
      fireEvent.change(screen.getByTestId('pick-files'), { target: { files: [new File(['hi'], 'big.zip')] } })
      await waitFor(() => expect(screen.getByTestId('chip')).toBeTruthy())
      fireEvent.click(screen.getByRole('button', { name: 'Cancel upload of big.zip' }))
      expect(signal?.aborted).toBe(true)
      expect(screen.queryByTestId('chip')).toBeNull()
    })

    it('Retry re-uploads a failed file and it becomes ready', async () => {
      const client = setup({})
      const up = vi
        .spyOn(client, 'uploadMedia')
        .mockRejectedValueOnce(new Error('flaky'))
        .mockImplementation(async (_b, m) => ref(m.name))
      mount('general', client)
      fireEvent.change(screen.getByTestId('pick-files'), { target: { files: [new File(['hi'], 'a.txt')] } })
      await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('error'))
      fireEvent.click(screen.getByTestId('chip-retry'))
      await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('ready'))
      expect(up).toHaveBeenCalledTimes(2)
      expect(screen.getAllByTestId('chip')).toHaveLength(1)
    })
  })
})

// The screenshot hotkey in the composer: a capture dropped for a thread becomes a chip with a thumbnail, the box takes
// focus for a line of text, ✕ removes it (and lets its picture go), and nothing is sent until the owner sends.
describe('capture chip', () => {
  const created: string[] = []
  const revoked: string[] = []
  beforeEach(() => {
    useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, dropFocus: {} })
    created.length = 0
    revoked.length = 0
    let n = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const u = `blob:thumb-${++n}`
      created.push(u)
      return u
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => void revoked.push(u))
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  const mount = (threadId: string, client = setup({})) =>
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <Composer threadId={threadId} placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
  const png = () =>
    new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'Screenshot 2026-11-13 at 09.30.00.png', { type: 'image/png' })

  describe('a capture in the composer', () => {
    it('waits for the composer, then shows a chip with its thumbnail and focuses the box; nothing is sent', async () => {
      const client = setup({})
      const send = vi.spyOn(client, 'sendMessage')
      useComposerStore.getState().dropFiles('general', [png()], { focus: true }) // before the thread's composer is up
      mount('general', client)
      await waitFor(() => expect(screen.getByTestId('chip')).toBeTruthy())
      const thumb = screen.getByTestId('chip-thumb') as HTMLImageElement
      expect(thumb.getAttribute('src')).toBe(created[0])
      expect(thumb.getAttribute('alt')).toBe('') // the name beside it says what it is
      expect(screen.getByTestId('chip').textContent).toContain('Screenshot 2026-11-13 at 09.30.00.png')
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Message')))
      expect(send).not.toHaveBeenCalled()
    })
  })
})

// Drop files on the chat -> the composer's attach flow; upload failures say why; paste image still attaches.
describe('drop upload', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const file = (name: string, type = 'text/plain', body = 'x') => new File([body], name, { type })
  const dt = (files: File[], types: string[] = ['Files']) => ({ types, files, items: [], dropEffect: 'none' })

  function mount(client = setup({})) {
    const view = render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <DropZone threadId="t1" data-testid="zone">
            <Composer threadId="t1" placeholder="Message" />
          </DropZone>
        </ClientProvider>
      </StorageProvider>,
    )
    return { client, ...view }
  }

  describe('drop to attach', () => {
    it('shows an overlay while files hover and attaches every dropped file as a chip', async () => {
      const { client } = mount()
      const up = vi.spyOn(client, 'uploadMedia')
      const zone = screen.getByTestId('zone')
      fireEvent.dragEnter(zone, { dataTransfer: dt([]) })
      expect(screen.getByTestId('drop-overlay')).toBeTruthy()
      fireEvent.drop(zone, { dataTransfer: dt([file('a.txt'), file('b.png', 'image/png')]) })
      expect(screen.queryByTestId('drop-overlay')).toBeNull()
      await waitFor(() => expect(up).toHaveBeenCalledTimes(2))
      expect(screen.getByText('a.txt')).toBeTruthy()
      expect(screen.getByText('b.png')).toBeTruthy()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Send' }).getAttribute('aria-disabled')).toBeNull())
    })

    it('a computer with a mouse whose primary pointer reads coarse can still drop files (#1690)', () => {
      vi.stubGlobal(
        'matchMedia',
        (q: string) =>
          ({ matches: q === '(pointer: coarse)' || q === '(any-pointer: fine)', media: q }) as MediaQueryList,
      )
      const { client } = mount()
      const up = vi.spyOn(client, 'uploadMedia')
      const zone = screen.getByTestId('zone')
      const ev = createEvent.drop(zone, { dataTransfer: dt([file('a.txt')]) })
      fireEvent(zone, ev)
      expect(ev.defaultPrevented).toBe(true) // else the browser navigates away to the file
      expect(up).toHaveBeenCalled()
    })

    it('shows the real reason when the upload is refused', async () => {
      const client = setup({})
      client.uploadMedia = async () => {
        throw new HttpError(507, undefined, { error: 'disk full' })
      }
      mount(client)
      fireEvent.drop(screen.getByTestId('zone'), { dataTransfer: dt([file('a.txt')]) })
      expect(await screen.findByText("Couldn't upload: the server is out of storage space")).toBeTruthy()
    })

    it('attaches a pasted image with its caption, and files copied in Finder without their names', async () => {
      const { client } = mount()
      const up = vi.spyOn(client, 'uploadMedia')
      const message = screen.getByLabelText('Message') as HTMLTextAreaElement
      const caption = 'Meeting caption 🌙 שלום'
      fireEvent.paste(message, {
        clipboardData: {
          files: [file('shot.png', 'image/png')],
          getData: (type: string) => (type === 'text/plain' ? caption : ''),
        },
      })
      await waitFor(() => expect(up).toHaveBeenCalledTimes(1))
      expect(message.value).toBe(caption)
      const copied = [file('a.txt'), file('b.pdf', 'application/pdf')]
      const paste = createEvent.paste(message, { clipboardData: { files: copied, getData: () => 'a.txt\nb.pdf' } })
      fireEvent(message, paste)
      await waitFor(() => expect(up).toHaveBeenCalledTimes(3))
      expect(paste.defaultPrevented).toBe(true) // else the browser pastes the names
      expect(message.value).toBe(caption)
    })
  })
})

// In the iPhone app the picker sheet closes at once, but TalosPicker answers only when every photo has been read (iCloud
describe('native pick waits', () => {
  const g = globalThis as unknown as Record<string, unknown>
  afterEach(() => {
    cleanup()
    delete g.Capacitor
    resetComposer()
    vi.restoreAllMocks()
  })

  type Answer = { files: { name: string; mime: string; base64: string }[] }
  const file = (name = 'IMG_1.jpg') => ({ name, mime: 'image/jpeg', base64: btoa('x') })
  const photo: Answer = { files: [file()] }
  const CHOICES = [
    ['photos', 'pickPhotos', 'Getting your photo…'],
    ['camera', 'takePhoto', 'Getting your photo…'],
    ['files', 'pickFiles', 'Getting your file…'],
  ] as const

  /** The composer in the iPhone app. Each call to the plugin waits in `calls` until the test answers it. */
  async function mount(threadId = 'general') {
    const calls: { method: string; resolve: (v: Answer) => void; reject: (e: unknown) => void }[] = []
    const method = (name: string) => () =>
      new Promise<Answer>((resolve, reject) => calls.push({ method: name, resolve, reject }))
    g.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        TalosPicker: {
          pickPhotos: method('pickPhotos'),
          takePhoto: method('takePhoto'),
          pickFiles: method('pickFiles'),
        },
      },
    }
    const client = setup({})
    const send = vi.spyOn(client, 'sendMessage')
    const upload = vi.spyOn(client, 'uploadMedia')
    const storage = createMemoryStorage()
    const ui = (thread: string | null) => (
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          {thread === null ? null : <Composer threadId={thread} placeholder="Message" />}
        </ClientProvider>
      </StorageProvider>
    )
    const view = render(ui(threadId))
    await act(async () => {})
    const open = async (thread: string | null) => {
      view.rerender(ui(thread))
      await act(async () => {})
    }
    return { calls, send, upload, open }
  }
  const openMenu = () => {
    const plus = screen.getByRole('button', { name: 'Attach' })
    fireEvent.pointerDown(plus, { button: 0, ctrlKey: false })
    fireEvent.click(plus)
  }
  const choose = async (which: string) => {
    openMenu()
    fireEvent.click(screen.getByTestId(`attach-${which}`))
    await act(async () => {})
  }
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const type = (value: string) => fireEvent.change(box(), { target: { value } })
  const tapSend = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await act(async () => {})
  }
  const waiting = () => screen.queryByTestId('picking')?.textContent ?? null
  const stopWaiting = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }))
    await act(async () => {})
  }
  const chipNames = (thread: string) => (useComposerStore.getState().chips[thread] ?? []).map((c) => c.name)
  const attachmentCounts = (send: { mock: { calls: { attachments?: unknown[] | undefined }[][] } }) =>
    send.mock.calls.map(([m]) => m?.attachments?.length)

  describe('a pick the iPhone app has not answered yet', () => {
    it.each(CHOICES)(
      '%s: the box says it is coming and Send waits, then both go together',
      async (which, name, words) => {
        const { calls, send } = await mount()
        await choose(which)
        expect(calls.map((c) => c.method)).toEqual([name])
        type('What does this sign say?')
        await tapSend()
        fireEvent.keyDown(box(), { key: 'Enter' }) // a hardware keyboard
        await act(async () => {})
        expect(send).not.toHaveBeenCalled()
        expect(box().value).toBe('What does this sign say?')
        expect(waiting() ?? '').toContain(words)
        expect(screen.getByTestId('composer-note').textContent).toMatch(/^Waiting for your (photo|file)\./)

        await act(async () => calls[0]?.resolve(photo))
        await waitFor(() => expect(screen.getByTestId('chip').dataset.state).toBe('ready'))
        expect(waiting()).toBeNull()
        expect(screen.queryByTestId('composer-note')).toBeNull()
        await tapSend()
        expect(attachmentCounts(send)).toEqual([1])
      },
    )

    it('Stop waiting lets the caption go alone, and what arrives after that is not attached', async () => {
      const { calls, send, upload } = await mount()
      await choose('photos')
      type('No photo then')
      await tapSend()
      await stopWaiting()
      expect(waiting()).toBeNull()
      expect(screen.queryByTestId('composer-note')).toBeNull()
      await tapSend()
      expect(attachmentCounts(send)).toEqual([0])

      await act(async () => calls[0]?.resolve(photo))
      expect(upload).not.toHaveBeenCalled()
      expect(chipNames('general')).toEqual([])
    })

    it('a dismissed picker and an error each end the wait', async () => {
      const { calls, send } = await mount()
      await choose('photos')
      await act(async () => calls[0]?.resolve({ files: [] }))
      expect(waiting()).toBeNull()
      await choose('photos')
      await act(async () => calls[1]?.reject({ message: 'could not read a photo' }))
      expect(waiting()).toBeNull()
      expect(screen.getByRole('alert').textContent).toContain("Couldn't attach: could not read a photo")
      type('hello')
      await tapSend()
      expect(attachmentCounts(send)).toEqual([0])
    })
  })

  describe('the owner changes threads while the photo is read', () => {
    it('only the thread it was picked in waits, and the photo goes there', async () => {
      const { calls, send, open } = await mount('general')
      await choose('photos')
      await open('t2')
      expect(waiting()).toBeNull()
      type('other thread')
      await tapSend()
      expect(attachmentCounts(send)).toEqual([0])

      await act(async () => calls[0]?.resolve(photo))
      expect(screen.queryByTestId('chip')).toBeNull()
      expect(chipNames('t2')).toEqual([])
      expect(chipNames('general')).toEqual(['IMG_1.jpg'])
      await open('general')
      expect(screen.getByTestId('chip').textContent).toContain('IMG_1.jpg')
      expect(waiting()).toBeNull()
    })
  })

  it('a sign-out ends the wait: the photo is not attached for whoever signs in next, and no error is told', async () => {
    const { calls, upload } = await mount()
    await choose('photos')
    act(() => resetComposer())
    expect(waiting()).toBeNull()
    await act(async () => calls[0]?.resolve(photo))
    expect(upload).not.toHaveBeenCalled()
    expect(chipNames('general')).toEqual([])
  })
})
