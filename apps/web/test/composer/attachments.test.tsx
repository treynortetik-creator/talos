import { type AttachmentRefT, MAX_MESSAGE_ATTACHMENTS } from '@talos-app/protocol'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { type Chip, resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { DropZone } from '../../src/features/composer/DropZone.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { NativePicker } from '../../src/lib/native.ts'
import { MAX_MESSAGE_CHARS } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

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
    it('picking one over the limit keeps only the files that fit, and a held message does not go without the rest', async () => {
      const { client } = mount('general', setup(), true)
      const up = vi.spyOn(client, 'uploadMedia')
      fireEvent.change(screen.getByTestId('pick-files'), { target: { files: files(1) } })
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      fireEvent.change(screen.getByTestId('pick-files'), { target: { files: files(MAX) } })
      await waitFor(() => expect(chipCount()).toBe(MAX))
      // every file shows before the first upload begins: the uploads are over when each one is ready
      await waitFor(() => expect(screen.getAllByTestId('chip').every((c) => c.dataset.state === 'ready')).toBe(true))
      expect(up.mock.calls.map(([, meta]) => meta.name)).toEqual([...files(1), ...files(MAX - 1)].map((f) => f.name))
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
  afterEach(cleanup)

  const file = (name: string, type = 'text/plain') => new File(['x'], name, { type })
  describe('drop to attach', () => {
    it('pastes an image and caption from the page, then files in the box without their names', async () => {
      const { client } = mount('t1', setup(), true)
      const up = vi.spyOn(client, 'uploadMedia')
      const message = box()
      const caption = 'Meeting caption 🌙 שלום'
      fireEvent.paste(screen.getByTestId('zone'), {
        clipboardData: {
          files: [file('shot.png', 'image/png')],
          getData: (type: string) => (type === 'text/plain' ? caption : ''),
        },
      })
      expect(document.activeElement).toBe(message)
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

  type Answer = Awaited<ReturnType<NativePicker['pickPhotos']>>
  const photo: Answer = { files: [{ name: 'IMG_1.jpg', mime: 'image/jpeg', base64: btoa('x') }] }
  async function mountPicker() {
    const picker = Promise.withResolvers<Answer>()
    const pickPhotos = vi.fn<NativePicker['pickPhotos']>(() => picker.promise)
    g.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: { TalosPicker: { pickPhotos, takePhoto: () => picker.promise, pickFiles: () => picker.promise } },
    }
    const client = setup({})
    const send = vi.spyOn(client, 'sendMessage')
    const upload = vi.spyOn(client, 'uploadMedia')
    mount('general', client)
    await act(async () => {})
    return { picker, pickPhotos, send, upload }
  }
  const choosePhotos = async () => {
    const plus = screen.getByRole('button', { name: 'Attach' })
    fireEvent.pointerDown(plus, { button: 0, ctrlKey: false })
    fireEvent.click(plus)
    fireEvent.click(screen.getByTestId('attach-photos'))
    await act(async () => {})
  }
  const tapSend = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await act(async () => {})
  }
  const waiting = () => screen.queryByTestId('picking')?.textContent ?? null
  it('a caption waits for its photo and sends with it', async () => {
    const { picker, pickPhotos, send } = await mountPicker()
    pickPhotos.mockResolvedValueOnce({ files: [], failed: [1], next: 'second' })
    await choosePhotos()
    expect(pickPhotos.mock.calls).toEqual([[{ limit: MAX_MESSAGE_ATTACHMENTS }], [{ next: 'second' }]])
    fireEvent.change(box(), { target: { value: 'What does this sign say?' } })
    await tapSend()
    fireEvent.keyDown(box(), { key: 'Enter' }) // a hardware keyboard
    await act(async () => {})
    expect(send).not.toHaveBeenCalled()
    expect(box().value).toBe('What does this sign say?')
    await act(async () => picker.resolve(photo))
    await waitFor(() => expect(screen.getByTestId('chip').dataset.state).toBe('ready'))
    expect(screen.getByText('Couldn’t add 1 photo. Pick it again.')).toBeTruthy() // one is missing: nothing goes by itself
    expect(send).not.toHaveBeenCalled()
    pickPhotos.mockRejectedValueOnce(new Error('Reconnect to your Mac and try again.'))
    await choosePhotos()
    expect(pickPhotos).toHaveBeenLastCalledWith({ limit: MAX_MESSAGE_ATTACHMENTS - 1 })
    expect(waiting()).toBeNull()
    expect(screen.getByText('Reconnect to your Mac and try again.')).toBeTruthy()
    await tapSend()
    expect(send.mock.calls.map(([m]) => [m.text, m.attachments?.length])).toEqual([['What does this sign say?', 1]])
  })

  it('a sign-out ends the wait: the photo is not attached for whoever signs in next, no upload starts', async () => {
    const { picker, upload } = await mountPicker()
    await choosePhotos()
    act(() => resetComposer())
    expect(waiting()).toBeNull()
    await act(async () => picker.resolve(photo))
    expect(upload).not.toHaveBeenCalled()
    expect(useComposerStore.getState().chips.general ?? []).toEqual([])
  })
})
