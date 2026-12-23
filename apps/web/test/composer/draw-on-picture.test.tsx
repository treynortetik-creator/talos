// Draw on a screenshot before sending it: the pencil on an image chip opens the editor, Done uploads the drawn-on picture in the
// original's place, and Cancel keeps the original. jsdom has no canvas, so the drawing calls and the encoded bytes are stand-ins.
import type { AttachmentRefT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { detectShell } from '../../src/lib/native/detect.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { Shell } from '../../src/Shell.tsx'
import { makeCard, setup } from '../cards/helpers.tsx'

vi.mock('../../src/lib/native/detect.ts', async (original) => ({
  ...(await original<typeof import('../../src/lib/native/detect.ts')>()),
  detectShell: vi.fn(() => 'none' as const),
}))

// the letters that fly between screens need a real layout and canvas
vi.mock('../../src/features/look/LookTransition.tsx', () => ({ LookTransition: () => null }))

/** What was painted on the last canvas: its size, the picture under the marks, and the path of each stroke. */
let painted: { width: number; height: number; picture?: unknown[]; strokes: string[] }
let encoded: Blob | null

beforeEach(() => {
  useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, dropFocus: {} })
  painted = { width: 0, height: 0, strokes: [] }
  encoded = new Blob(['edited pixels'], { type: 'image/png' })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:picture')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.stubGlobal(
    'Path2D',
    class {
      constructor(readonly d: string) {}
    },
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    painted = { width: this.width, height: this.height, strokes: [] }
    return {
      drawImage: (...picture: unknown[]) => void Object.assign(painted, { picture }),
      scale: () => {},
      stroke: (p: { d: string }) => void painted.strokes.push(p.d),
    } as never
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(encoded))
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.mocked(detectShell).mockReturnValue('none')
  localStorage.removeItem('talos.keymap.v1')
})

const png = (name = 'shot.png') => new File(['original pixels'], name, { type: 'image/png' })
const refFor = (id: string) =>
  ({
    media_id: id,
    kind: 'image',
    role: 'attachment',
    mime: 'image/png',
    name: 'shot.png',
    size: 13,
    sha256: '0'.repeat(64),
  }) as AttachmentRefT

function mount(files = [png()], ...answers: Promise<AttachmentRefT>[]) {
  const client = setup({})
  const upload = vi.spyOn(client, 'uploadMedia')
  for (const a of answers) upload.mockReturnValueOnce(a)
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
  act(() => useComposerStore.getState().dropFiles('general', files))
  return { client, upload }
}
const button = (name: string) => screen.getByRole('button', { name })
/** Opens the editor on a picture that stands upright at 300 x 600 and is shown at half that size. */
async function openEditor() {
  fireEvent.click(await screen.findByRole('button', { name: 'Draw on this picture' }))
  return loadPicture()
}
async function loadPicture() {
  const img = await screen.findByTestId('draw-picture')
  Object.defineProperties(img, { naturalWidth: { value: 300 }, naturalHeight: { value: 600 } })
  fireEvent.load(img)
  const surface = screen.getByTestId('draw-surface')
  surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 150, height: 300 }) as DOMRect
  return surface
}
function drag(el: Element, from: [number, number], to: [number, number], pointerType = 'mouse') {
  const at = ([clientX, clientY]: [number, number]) => ({ clientX, clientY, pointerId: 1, button: 0, pointerType })
  fireEvent.pointerDown(el, at(from))
  fireEvent.pointerMove(el, at([(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]))
  fireEvent.pointerMove(el, at(to))
  fireEvent.pointerUp(el, at(to))
}

describe('drawing on a picture before sending it', () => {
  it('Done uploads exactly the drawn-on picture, and the message carries it instead of the original', async () => {
    const { client, upload } = mount(
      [png()],
      Promise.resolve(refFor('md_original')),
      Promise.resolve(refFor('md_edited')),
    )
    const send = vi.spyOn(client, 'sendMessage')
    const surface = await openEditor()
    drag(surface, [10, 10], [50, 60], 'touch') // the pen is chosen when the editor opens
    fireEvent.click(button('Arrow'))
    drag(surface, [20, 200], [100, 200])
    fireEvent.click(button('Done'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // full size and upright, with the pen line and the arrow where the finger was on the half-size picture
    expect(painted).toMatchObject({ width: 300, height: 600 })
    expect(painted.strokes).toHaveLength(2)
    expect(painted.strokes[0]).toMatch(/^M 20 20 .*L 100 120$/)
    expect(painted.strokes[1]).toMatch(/^M 40 400 L 200 400 /)

    expect(upload).toHaveBeenCalledTimes(2)
    const file = upload.mock.calls[1]?.[0] as File
    expect(file.name).toBe('shot.png')
    expect(await file.text()).toBe('edited pixels')
    await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('ready')) // one chip, not two
    fireEvent.click(button('Send'))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send.mock.calls[0]?.[0].attachments?.map((a) => a.media_id)).toEqual(['md_edited'])
  })

  it('Cancel, Escape and Done with nothing drawn keep the original', async () => {
    const { upload } = mount()
    await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('ready'))
    const before = useComposerStore.getState().chips.general
    drag(await openEditor(), [10, 10], [50, 60])
    fireEvent.click(button('Cancel'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    drag(await openEditor(), [10, 10], [50, 60])
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await openEditor()
    fireEvent.click(button('Done'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(upload).toHaveBeenCalledTimes(1)
    expect(useComposerStore.getState().chips.general).toEqual(before)
  })

  it('a drawing that cannot be saved stays open with its marks and says what to do', async () => {
    const { upload } = mount()
    const surface = await openEditor()
    drag(surface, [10, 10], [50, 60])
    encoded = null
    fireEvent.click(button('Done'))
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not be saved.*Try again.*Cancel/)
    expect(upload).toHaveBeenCalledTimes(1)
    encoded = new Blob(['edited pixels'], { type: 'image/png' })
    fireEvent.click(button('Done'))
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
    expect(painted.strokes).toHaveLength(1)
  })
})

let navigate: ReturnType<typeof useNavigate>
function Where() {
  const { pathname, search } = useLocation()
  navigate = useNavigate()
  return <div data-testid="where">{pathname + search}</div>
}
function Thread() {
  const { thread = '' } = useParams()
  return <Composer key={thread} threadId={thread} placeholder="Message" />
}
/** The real shell around two threads, each with its own message box, as ThreadView keys it. */
function mountApp() {
  const client = setup({ cards: [makeCard()] })
  client.store.setState((s) => {
    const general = s.threads.find((x) => x.id === 'general')
    if (!general) throw new Error('no general thread')
    return { ...s, threads: [general, { ...general, id: 'second', name: 'Second' }] }
  })
  const upload = vi.spyOn(client, 'uploadMedia')
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/t/second', '/t/general']} initialIndex={1}>
          <Where />
          <Routes>
            <Route element={<Shell />}>
              <Route path="/t/:thread" element={<Thread />} />
              <Route path="*" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  act(() => useComposerStore.getState().dropFiles('general', [png()]))
  return { upload }
}
const go = (to: string | -1) => act(() => void (to === -1 ? navigate(-1) : navigate(to)))
const where = () => screen.getByTestId('where').textContent
const marksShown = () => screen.getByTestId('draw-surface').querySelectorAll('path').length

describe('leaving the thread with a drawing open', () => {
  it.each([
    ['Back or a swipe', -1],
    ['a tapped notification', '/t/second'],
    ['a link to another page', '/settings'],
  ] as const)(
    '%s leaves the marks waiting: they are there again in that thread, and Undo and Done still work',
    async (_, to) => {
      const { upload } = mountApp()
      const surface = await openEditor()
      drag(surface, [10, 10], [50, 60])
      drag(surface, [20, 20], [70, 80])
      go(to)
      expect(where()).not.toBe('/t/general')
      expect(screen.queryByTestId('draw-surface')).toBeNull()
      go('/t/general')
      const again = await loadPicture()
      expect(marksShown()).toBe(2)
      fireEvent.click(button('Undo'))
      drag(again, [30, 30], [90, 90])
      fireEvent.click(button('Done'))
      await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
      expect(painted.strokes).toEqual([expect.stringMatching(/^M 20 20 /), expect.stringMatching(/^M 60 60 /)])
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(useComposerStore.getState().chips.general?.map((c) => c.drawing)).toEqual([undefined])
    },
  )
})
