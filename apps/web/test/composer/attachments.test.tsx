import { type AttachmentRefT, MAX_MESSAGE_ATTACHMENTS } from '@talos-app/protocol'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { type Chip, resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { DropZone } from '../../src/features/composer/DropZone.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { MAX_MESSAGE_CHARS } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

// what one test leaves in the composer never reaches the next
beforeEach(resetComposer)

const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement

function mount(threadId: string, client = setup({}), drop = false) {
  const composer = <Composer threadId={threadId} placeholder="Message" />
  const view = render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        {drop ? (
          <DropZone threadId={threadId} data-testid="zone">
            {composer}
          </DropZone>
        ) : (
          composer
        )}
      </ClientProvider>
    </StorageProvider>,
  )
  return { client, ...view }
}

const ref = (name: string, id = name): AttachmentRefT =>
  ({
    media_id: `md_${id}`,
    kind: 'file',
    role: 'attachment',
    mime: 'text/plain',
    name,
    size: 1,
    sha256: '0'.repeat(64),
  }) as AttachmentRefT

describe('attachment limit', () => {
  const MAX = MAX_MESSAGE_ATTACHMENTS
  beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
  afterEach(cleanup)

  const files = (n: number, type = 'text/plain') =>
    Array.from({ length: n }, (_, i) => new File(['x'], `f${i}.${type === 'text/plain' ? 'txt' : 'png'}`, { type }))
  const readyChip = (i: number): Chip => ({
    key: `k${i}`,
    name: `old${i}.txt`,
    state: 'ready',
    ref: ref(`old${i}.txt`, `old${i}`),
  })
  const preload = (n: number) =>
    act(() => useComposerStore.setState({ chips: { general: Array.from({ length: n }, (_, i) => readyChip(i)) } }))

  const chipCount = () => screen.queryAllByTestId('chip').length
  describe('the file limit of one message', () => {
    it('picking one over the limit keeps only the files that fit', async () => {
      const { client } = mount('general', setup(), true)
      const up = vi.spyOn(client, 'uploadMedia')
      fireEvent.change(screen.getByTestId('pick-files'), { target: { files: files(MAX + 1) } })
      await waitFor(() => expect(chipCount()).toBe(MAX))
      // every file shows before the first upload begins: the uploads are over when each one is ready
      await waitFor(() => expect(screen.getAllByTestId('chip').every((c) => c.dataset.state === 'ready')).toBe(true))
      expect(up.mock.calls.map(([, meta]) => meta.name)).toEqual(files(MAX).map((file) => file.name))
    })

    it('"Send as a text file" counts too: with the limit reached nothing uploads and the words stay in the box', async () => {
      const { client } = mount('general', setup(), true)
      const up = vi.spyOn(client, 'uploadMedia')
      preload(MAX)
      fireEvent.change(box(), { target: { value: 'x'.repeat(MAX_MESSAGE_CHARS + 1) } })
      fireEvent.click(screen.getByTestId('send-as-file'))
      expect(up).not.toHaveBeenCalled()
      expect(box().value.length).toBe(MAX_MESSAGE_CHARS + 1)
      expect(chipCount()).toBe(MAX)
    })
  })
})

describe('big paste and chips', () => {
  beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
  afterEach(cleanup)

  const paste = (n: number) => fireEvent.change(box(), { target: { value: 'x'.repeat(n) } })
  describe('D5 big paste', () => {
    it('if that upload fails, the text is NOT cleared', async () => {
      const client = setup({})
      vi.spyOn(client, 'uploadMedia').mockRejectedValue(new Error('down'))
      mount('general', client)
      paste(40_000)
      fireEvent.click(screen.getByTestId('send-as-file'))
      await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('error'))
      expect(box().value.length).toBe(40_000)
    })
  })

  describe('D31 attachment chips', () => {
    it('an upload that finishes while the owner is in another thread still lands in its own thread', async () => {
      const client = setup({})
      let done: (r: AttachmentRefT) => void = () => {}
      vi.spyOn(client, 'uploadMedia').mockImplementation(() => new Promise((r) => (done = r)))
      const first = mount('general', client)
      fireEvent.change(screen.getByTestId('pick-files'), { target: { files: [new File(['hi'], 'slow.txt')] } })
      await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('uploading'))
      first.unmount()
      mount('errands', client)
      await act(async () => done(ref('slow.txt')))
      expect(screen.queryByTestId('chip')).toBeNull()
      expect(useComposerStore.getState().chips.general?.[0]?.state).toBe('ready')
      expect(useComposerStore.getState().chips.errands ?? []).toHaveLength(0)
    })
  })
})

describe('drop upload', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const file = (name: string, type = 'text/plain') => new File(['x'], name, { type })
  describe('drop to attach', () => {
    it('attaches a pasted image with its caption, and files copied in Finder without their names', async () => {
      const { client } = mount('t1', setup(), true)
      const up = vi.spyOn(client, 'uploadMedia')
      const message = screen.getByLabelText('Message') as HTMLTextAreaElement
      const caption = 'Meeting caption 🌙 שלום'
      fireEvent.paste(message, {
        clipboardData: {
          files: [file('shot.png', 'image/png')],
          getData: (type: string) => (type === 'text/plain' ? caption : ''),
        },
      })
      await waitFor(() => expect(screen.getByTestId('chip').dataset.state).toBe('ready'))
      expect(message.value).toBe(caption)
      const copied = [file('a.txt'), file('b.pdf', 'application/pdf')]
      const paste = createEvent.paste(message, { clipboardData: { files: copied, getData: () => 'a.txt\nb.pdf' } })
      fireEvent(message, paste)
      await waitFor(() => expect(up.mock.calls.map(([, meta]) => meta.name)).toContain('b.pdf'))
      expect(paste.defaultPrevented).toBe(true) // else the browser pastes the names
      expect(message.value).toBe(caption)
    })
  })
})

// The iPhone picker can close before iCloud delivers the photo.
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
  async function mount() {
    const picker = Promise.withResolvers<Answer>()
    g.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        TalosPicker: {
          pickPhotos: () => picker.promise,
          takePhoto: () => picker.promise,
          pickFiles: () => picker.promise,
        },
      },
    }
    const client = setup({})
    const send = vi.spyOn(client, 'sendMessage')
    const upload = vi.spyOn(client, 'uploadMedia')
    const storage = createMemoryStorage()
    render(
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          <Composer threadId="general" />
        </ClientProvider>
      </StorageProvider>,
    )
    await act(async () => {})
    return { picker, send, upload }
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
  const type = (value: string) => fireEvent.change(box(), { target: { value } })
  const tapSend = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await act(async () => {})
  }
  const waiting = () => screen.queryByTestId('picking')?.textContent ?? null
  const chipNames = (thread: string) => (useComposerStore.getState().chips[thread] ?? []).map((c) => c.name)
  it('a caption waits for its photo and sends with it', async () => {
    const { picker, send } = await mount()
    await choose('photos')
    type('What does this sign say?')
    await tapSend()
    fireEvent.keyDown(box(), { key: 'Enter' }) // a hardware keyboard
    await act(async () => {})
    expect(send).not.toHaveBeenCalled()
    expect(box().value).toBe('What does this sign say?')
    await act(async () => picker.resolve(photo))
    await waitFor(() => expect(screen.getByTestId('chip').dataset.state).toBe('ready'))
    await tapSend()
    expect(send.mock.calls.map(([m]) => [m.text, m.attachments?.length])).toEqual([['What does this sign say?', 1]])
  })

  it('a sign-out ends the wait: the photo is not attached for whoever signs in next, no upload starts', async () => {
    const { picker, upload } = await mount()
    await choose('photos')
    act(() => resetComposer())
    expect(waiting()).toBeNull()
    await act(async () => picker.resolve(photo))
    expect(upload).not.toHaveBeenCalled()
    expect(chipNames('general')).toEqual([])
  })
})
