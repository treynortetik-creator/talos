// In the iPhone app the picker sheet closes at once, but TalosPicker answers only when every photo has been read (iCloud
// originals are downloaded first). Until then the box says so and Send waits, in the thread the photo was picked in.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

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

  it('an error after Stop waiting says nothing', async () => {
    const { calls } = await mount()
    await choose('photos')
    await stopWaiting()
    await act(async () => calls[0]?.reject({ message: 'could not read a photo' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a late answer to a stopped wait does not end or fill the wait that followed it', async () => {
    const { calls } = await mount()
    await choose('photos')
    await stopWaiting()
    await choose('files')
    await act(async () => calls[0]?.resolve({ files: [file('old.jpg')] }))
    expect(waiting()).toContain('Getting your file…')
    await act(async () => calls[1]?.resolve({ files: [file('new.jpg')] }))
    expect(chipNames('general')).toEqual(['new.jpg'])
    expect(waiting()).toBeNull()
  })

  it('a second pick the phone refuses says why in plain words, and the first is still waited for', async () => {
    const { calls } = await mount()
    await choose('photos')
    await choose('files')
    const refusal = 'a picker is already open'
    const plugin = join(import.meta.dirname, '../../../mobile/ios/App/App/Plugins/TalosPicker.swift')
    expect(readFileSync(plugin, 'utf8')).toContain(`call.reject("${refusal}")`) // the words the app really answers with
    await act(async () => calls[1]?.reject({ message: refusal }))
    expect(screen.getByRole('alert').textContent).toContain('still getting your last photo or file')
    expect(waiting()).toContain('Getting your photo…')
    await act(async () => calls[0]?.resolve(photo))
    expect(chipNames('general')).toEqual(['IMG_1.jpg'])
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

  it('a plugin that throws at once ends the wait too', async () => {
    await mount()
    const plugins = (g.Capacitor as { Plugins: { TalosPicker: Record<string, unknown> } }).Plugins
    plugins.TalosPicker.takePhoto = () => {
      throw new Error('no view')
    }
    await choose('camera')
    expect(waiting()).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('no view')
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

  it('a photo for another thread neither closes the menu open here nor takes the focus', async () => {
    const { calls, open } = await mount('general')
    await choose('photos')
    await open('t2')
    openMenu()
    await act(async () => {})
    expect(screen.queryByTestId('attach-photos')).not.toBeNull()
    await act(async () => calls[0]?.resolve(photo))
    expect(chipNames('general')).toEqual(['IMG_1.jpg'])
    expect(screen.queryByTestId('attach-photos')).not.toBeNull()
    expect(document.activeElement).not.toBe(box())
  })

  it('coming back before it arrives, the thread still waits and can still stop waiting', async () => {
    const { calls, open } = await mount('general')
    await choose('photos')
    await open(null) // the box is gone altogether (another screen)
    await open('general')
    expect(waiting()).toContain('Getting your photo…')
    await stopWaiting()
    await act(async () => calls[0]?.resolve(photo))
    expect(chipNames('general')).toEqual([])
  })

  it.each([['t2'], [null]])('an error while %s is open is told in its own thread', async (elsewhere) => {
    const { calls, open } = await mount('general')
    await choose('photos')
    await open(elsewhere)
    await act(async () => calls[0]?.reject({ message: 'could not read a photo' }))
    expect(screen.queryByRole('alert')).toBeNull()
    await open('general')
    expect(screen.getByRole('alert').textContent).toContain('could not read a photo')
    expect(waiting()).toBeNull()
  })

  it('photos over the limit are told in their own thread', async () => {
    const { calls, open } = await mount('general')
    await choose('photos')
    await open('t2')
    await act(async () => calls[0]?.resolve({ files: Array.from({ length: 40 }, (_, i) => file(`${i}.jpg`)) }))
    expect(screen.queryByRole('alert')).toBeNull()
    await open('general')
    expect(screen.getByRole('alert').textContent).toContain('not added')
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
