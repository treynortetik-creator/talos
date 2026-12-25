import net from 'node:net'
import { type AttachmentRefT, newUlid, type ProblemT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import type { MouseEvent } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { ProblemController } from '../../src/features/problems/controller.ts'
import { ShareScreen } from '../../src/features/share/index.tsx'
import { memoryPendingStore } from '../../src/features/share/shareTarget.ts'
import { SHARE_MEDIA_DONE_EVENT } from '../../src/features/threads/shareAttachment.ts'
import { useDelivery } from '../../src/features/threads/useDelivery.ts'
import { ClientProvider, type TalosClient, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

// A link that is up but passes nothing (#2307). A shared photo is uploaded to a server that takes the connection and never
// answers (a real local socket). The composer gives such an upload up; the /share page, the Files pane and a problem
// report's picture must too, and none of them may cut off a slow upload that is still moving.
describe('share upload stall', () => {
  const TEN_MIN = 10 * 60_000
  const realSetTimeout = globalThis.setTimeout.bind(globalThis)

  let server: net.Server
  let asked = 0
  let hungUp = 0
  const socks = new Set<net.Socket>()
  beforeEach(async () => {
    asked = 0
    hungUp = 0
    useComposerStore.setState({ chips: {} })
    server = net.createServer((s) => {
      socks.add(s)
      s.on('error', () => {})
      s.once('data', () => {
        asked++
        // only a connection that carried a request: after an abort Node's fetch opens an empty one and shuts it again
        s.on('close', () => hungUp++)
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  })
  afterEach(async () => {
    cleanup()
    vi.useRealTimers()
    for (const s of socks) s.destroy()
    socks.clear()
    await new Promise((r) => server.close(r))
  })

  /** The app's own upload code (socket-upload.ts), pointed at the silent server. */
  function silentUpload(): TalosClient['uploadMedia'] {
    const port = (server.address() as net.AddressInfo).port
    const real = createSocketClient({
      storage: createMemoryStorage(),
      fetchImpl: ((u: string, init: RequestInit) =>
        fetch(`http://127.0.0.1:${port}${u}`, {
          method: 'POST',
          body: init.body as BodyInit,
          signal: init.signal ?? null,
        })) as typeof fetch,
    })
    return (b, m) => real.uploadMedia(b, m)
  }
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => realSetTimeout(r, 5))
  }
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

  async function sharePage(client: TalosClient) {
    const store = memoryPendingStore()
    const blob = new Blob(['x'], { type: 'image/jpeg' })
    await store.put({ id: 'p1', at: Date.now(), files: [{ name: 'ticket.jpg', type: 'image/jpeg', blob }] } as never)
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/share?pending=p1']}>
          <Routes>
            <Route path="/share" element={<ShareScreen store={store} />} />
            <Route path="/t/:thread" element={<p data-testid="landed">thread</p>} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    const send = await screen.findByRole('button', { name: 'Send' })
    fireEvent.change(screen.getByLabelText(/What should .* do\?/), { target: { value: 'file this' } })
    return send
  }

  it('the share page gives a stalled upload up too, keeps the note, and can be tried again', async () => {
    const client = createFakeClient()
    const works = client.uploadMedia
    client.uploadMedia = silentUpload()
    const send = await sharePage(client)
    fakeTimers()
    fireEvent.click(send)
    await until(() => asked > 0)
    expect(asked).toBe(1)
    await advance(TEN_MIN)
    const button = screen.getByRole('button', { name: /Send/ }) as HTMLButtonElement
    expect({ button: button.textContent, disabled: button.disabled }).toEqual({ button: 'Send', disabled: false })
    expect(screen.getByRole('alert').textContent).toMatch(/no answer.*try again/i)
    expect((screen.getByLabelText(/What should .* do\?/) as HTMLTextAreaElement).value).toBe('file this')
    expect(client.sent).toHaveLength(0)
    // the request itself was ended, not just forgotten
    await until(() => hungUp > 0)
    expect(hungUp).toBe(1)

    vi.useRealTimers()
    client.uploadMedia = works
    fireEvent.click(button)
    expect(await screen.findByTestId('landed')).toBeTruthy()
    expect(client.sent).toHaveLength(1)
    expect(client.sent[0]).toMatchObject({ type: 'message', text: 'file this' })
  })

  const pick = (files: File[]) => fireEvent.change(screen.getByTestId('files-upload-input'), { target: { files } })
  const uploadButton = () => screen.getByRole('button', { name: /Upload a file to/ }) as HTMLButtonElement

  it('the Files pane gives a stalled upload up, says so, and lets the owner upload again', async () => {
    const client = setup()
    const put = vi.spyOn(client.files as { put: (...a: never[]) => unknown }, 'put')
    client.uploadMedia = silentUpload()
    renderWith(<ThreadFilesScreen />, client, '/files?t=general')
    await screen.findByTestId('files-upload-input')
    fakeTimers()
    pick([new File(['x'], 'ticket.jpg', { type: 'image/jpeg' })])
    await until(() => asked > 0)
    expect(asked).toBe(1)
    expect(uploadButton().disabled).toBe(true)
    await advance(TEN_MIN)
    expect(uploadButton().disabled).toBe(false)
    expect(screen.getByRole('alert').textContent).toMatch(/ticket\.jpg.*no answer.*try again/i)
    expect(put).not.toHaveBeenCalled()
  })

  it('a problem report whose picture stalls is kept for later instead of sending forever', async () => {
    const client = createFakeClient()
    client.uploadMedia = silentUpload()
    const post = vi.fn(async () => ({ ok: true }) as const)
    const ctl = new ProblemController({ storage: createMemoryStorage(), client, post })
    const report: ProblemT = {
      id: newUlid(),
      kind: 'owner',
      source: 'web',
      name: 'Report',
      message: 'it broke',
      at: new Date().toISOString(),
      fingerprint: 'a'.repeat(16),
      frames: [],
      versions: { app: '1.2.3' },
      device: 'browser',
      routes: [],
      truncated: false,
    }
    fakeTimers()
    let result: unknown = 'still sending'
    void ctl
      .submit(report, { type: 'image/png', name: 'shot.png', bytes: new Uint8Array([1]).buffer })
      .then((r) => (result = r))
    await until(() => asked > 0)
    expect(asked).toBe(1)
    await vi.advanceTimersByTimeAsync(TEN_MIN)
    expect(result).toMatchObject({ sent: 0, kept: 1, stopped: 'offline' })
    expect(post).not.toHaveBeenCalled()
  })
})

// The relay refuses a shared file: the /share page gives the relay's reason, not "try again" (#2335).
// The app's own upload code (socket-upload.ts) reads the answer.
describe('upload refusal reason', () => {
  afterEach(cleanup)

  const GENERAL = "Couldn't send that. Your shared content is still here; try again."

  /** Shares one photo and presses Send. `upload` answers the upload; without it the upload works. `sendError` fails the send. */
  async function alertAfterSend(o: { upload?: () => Promise<Response>; sendError?: Error }) {
    const store = memoryPendingStore()
    const blob = new Blob(['x'], { type: 'image/jpeg' })
    await store.put({
      id: 'p1',
      at: Date.now(),
      files: [{ name: 'ticket.jpg', type: 'image/jpeg', size: blob.size, blob }],
    })
    const client = createFakeClient()
    if (o.upload) {
      const real = createSocketClient({ storage: createMemoryStorage(), fetchImpl: o.upload as typeof fetch })
      client.uploadMedia = (b, m) => real.uploadMedia(b, m)
    }
    if (o.sendError) client.sendOwnerFrame = () => Promise.reject(o.sendError)
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/share?pending=p1']}>
          <Routes>
            <Route path="/share" element={<ShareScreen store={store} />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Send' }))
    const text = (await screen.findByRole('alert')).textContent
    expect(client.sent).toHaveLength(0)
    expect(await store.get('p1')).toBeDefined() // the share is kept
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(false)
    return text
  }
  const refuse = (error: string, status: number) => async () => Response.json({ error }, { status })

  it.each([
    ['daily_limit', 429, "Couldn't upload: daily upload limit reached. Your shared content is still here."],
    [
      'rate_limited',
      429,
      "Couldn't upload: hourly upload limit reached, try again in a while. Your shared content is still here.",
    ],
    ['too_large', 413, 'Too big to send (max 50 MB). Your shared content is still here.'],
  ])('names the reason for %s', async (error, status, want) => {
    expect(await alertAfterSend({ upload: refuse(error, status) })).toBe(want)
  })

  it('control: an upload that never got there keeps the general line', async () => {
    const upload = async () => {
      throw new TypeError('Failed to fetch')
    }
    expect(await alertAfterSend({ upload })).toBe(GENERAL)
  })

  it('control: a send that fails after the upload is not called an upload failure', async () => {
    const sendError = new TalosClientError('rate_limited', 'Too many messages. Wait a minute.')
    expect(await alertAfterSend({ sendError })).toBe('Too many messages. Wait a minute.')
    cleanup()
    expect(await alertAfterSend({ sendError: new Error('the answer was lost') })).toBe(GENERAL)
  })
})

// Share on an attachment in the iPhone app asks the shell to fetch the file and open the share sheet. One share runs at a
// time, so a module-level flag (`nativePending`) makes every other Share tap do nothing until the shell answers with the
// `talos:share-media-done` window event, or a fallback timer runs out. Both of those live in the attachment's own hook:
// the window listener is removed and the timer is cleared when the row unmounts, and neither clears the flag. So a Share
// tap followed by leaving the thread before the shell answers (it downloads the file first) leaves the flag set for good:
// the answer arrives with nobody listening, and every Share button in the app is dead until the app is restarted.
describe('native share stuck after leaving thread', () => {
  const posted: unknown[] = []
  const scope = globalThis as unknown as Record<string, unknown>

  beforeEach(() => {
    posted.length = 0
    // the iPhone shell: Capacitor on iOS, with the share handler
    scope.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' }
    scope.webkit = { messageHandlers: { talosShareMedia: { postMessage: (m: unknown) => posted.push(m) } } }
  })
  afterEach(() => {
    cleanup()
    delete scope.Capacitor
    delete scope.webkit
  })

  const att = (n: number): AttachmentRefT =>
    ({
      media_id: `md_01JBF3V7Q8K2M4N6P8R0S2T4A${n}`,
      kind: 'file',
      name: `report-${n}.pdf`,
      mime: 'application/pdf',
      size: 2048,
    }) as AttachmentRefT

  const tap = { preventDefault: () => {} } as unknown as MouseEvent

  describe('Share in the iPhone app', () => {
    it('still works after a share was started and the thread was left before the shell answered', () => {
      const first = renderHook(() => useDelivery(att(1), 'ready'))
      expect(first.result.current.mode).toBe('native')
      act(() => first.result.current.onClick(tap))
      expect(posted).toHaveLength(1)

      // the owner goes back to the thread list while the shell is still fetching the file: no attachment is on screen
      first.unmount()
      // the shell's answer ("the sheet is up" / "the fetch failed") arrives now
      window.dispatchEvent(new CustomEvent(SHARE_MEDIA_DONE_EVENT))

      // later, in any thread: Share on another file
      const second = renderHook(() => useDelivery(att(2), 'ready'))
      act(() => second.result.current.onClick(tap))
      expect(posted).toHaveLength(2)
    })
  })
})
