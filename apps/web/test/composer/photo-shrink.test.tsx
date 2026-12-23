// Photos from the camera or the photo library are made smaller on the device before they are uploaded; files, small
// pictures and anything that cannot be made smaller go up exactly as they were picked.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { PREPARE_MAX_MS, resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { AppearanceSection } from '../../src/features/settings/sections.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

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
    done(new Blob([new Uint8Array(encodedBytes(this.width, this.height, quality as number))], { type: type as string }))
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
