// A link that is up but passes nothing (#2307). A shared photo is uploaded to a server that takes the connection and never
// answers (a real local socket). The composer gives such an upload up; the /share page, the Files pane and a problem
// report's picture must too, and none of them may cut off a slow upload that is still moving.
import net from 'node:net'
import { type AttachmentRefT, newUlid, type ProblemT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { ProblemController } from '../../src/features/problems/controller.ts'
import { ShareScreen } from '../../src/features/share/index.tsx'
import { memoryPendingStore } from '../../src/features/share/shareTarget.ts'
import { ClientProvider, type TalosClient, type UploadMeta } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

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

/** An upload the test moves by hand. */
function byHand(client: TalosClient) {
  const up: { meta?: UploadMeta; done?: (r: AttachmentRefT) => void } = {}
  const real = client.uploadMedia.bind(client)
  client.uploadMedia = async (blob, meta) => {
    up.meta = meta
    const ref = await real(blob, { name: meta.name })
    await new Promise<void>((resolve, reject) => {
      up.done = () => resolve()
      meta.signal?.addEventListener('abort', () => reject(new Error('Cancelled')))
    })
    return ref
  }
  return up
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

it('the share page does not cut off a slow upload that still moves', async () => {
  const client = createFakeClient()
  const up = byHand(client)
  const send = await sharePage(client)
  fakeTimers()
  fireEvent.click(send)
  await until(() => up.done !== undefined)
  for (let i = 1; i <= 20; i++) {
    await advance(29_000)
    act(() => up.meta?.onProgress?.(i / 20))
  }
  await advance(29_000)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('button', { name: 'Sending…' })).toBeTruthy()
  vi.useRealTimers()
  up.done?.({} as AttachmentRefT)
  expect(await screen.findByTestId('landed')).toBeTruthy()
  expect(client.sent).toHaveLength(1)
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
