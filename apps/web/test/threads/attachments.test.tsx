import { type AttachmentRefT, type MessageT, newId } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand'
import { AttachmentView, FileChip, ImageAttachment } from '../../src/features/threads/Attachments.tsx'
import { fetchTimeoutFor, MEDIA_FETCH_TIMEOUT_MS } from '../../src/features/threads/media.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { scriptedSockets } from '../helpers/scripted-socket.ts'

const mk = (kind: AttachmentRefT['kind'], mime: string, name: string, size = 2048): AttachmentRefT => ({
  media_id: newId('md'),
  kind,
  role: 'attachment',
  mime,
  name,
  size,
  sha256: 'a'.repeat(64),
})

describe('download name ext', () => {
  const client = { onFrame: () => () => {}, fetchMedia: () => {} } as unknown as TalosClient

  beforeEach(() => {
    vi.stubGlobal('fetch', async () => new Response(null))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('prepares an HTML file only on press and shares it as .html inside the tap', async () => {
    const share = vi.fn(async () => {})
    const fetchFile = vi.fn(async () => new Response('page'))
    vi.stubGlobal('fetch', fetchFile)
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    vi.stubGlobal('navigator', { canShare: () => true, share })
    const att = mk('file', 'text/html', 'Report (v2)')
    render(
      <ClientProvider client={client}>
        <FileChip att={att} />
      </ClientProvider>,
    )
    const link = await screen.findByTestId('attachment-share')
    expect(link.getAttribute('download')).toBe('Report (v2).html')
    expect(fetchFile).toHaveBeenCalledTimes(1) // HEAD only
    await act(async () => void fireEvent.pointerDown(link))
    fireEvent.click(link)
    expect(share).toHaveBeenCalledWith({ files: [expect.objectContaining({ name: 'Report (v2).html', size: 4 })] })
  })

  it('in the iPhone app a refused Share ends at once and says why', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'ios' })
    vi.stubGlobal('webkit', { messageHandlers: { talosShareMedia: { postMessage: () => {} } } })
    const chip = <FileChip att={mk('file', 'application/pdf', 'a.pdf')} />
    render(<ClientProvider client={client}>{chip}</ClientProvider>)
    fireEvent.click(await screen.findByTestId('attachment-share'))
    expect(screen.getByText(/Preparing/)).toBeTruthy()
    fireEvent(window, new CustomEvent('talos:share-media-done', { detail: 'unverified' }))
    expect(screen.queryByText(/Preparing/)).toBeNull()
    expect(screen.getByText('Reconnect to your Mac and try again.')).toBeTruthy()
  })

  it('a missing preview falls back to the original and the picture keeps its place on the next load', () => {
    const att = { ...mk('image', 'image/png', 'pot.png'), thumbnail_id: newId('md') }
    const draw = () =>
      render(
        <ClientProvider client={client}>
          <ImageAttachment att={att} onOpen={vi.fn()} />
        </ClientProvider>,
      )
    const first = draw()
    expect(screen.getByRole('img').getAttribute('src')).toBe(`/media/${att.thumbnail_id}?c=2`)
    fireEvent.error(screen.getByRole('img'))
    expect(screen.getByRole('img').getAttribute('src')).toBe(`/media/${att.media_id}?c=2`)
    fireEvent.load(
      Object.defineProperties(screen.getByRole('img'), { naturalWidth: { value: 800 }, naturalHeight: { value: 400 } }),
    )
    first.unmount()
    draw()
    expect(screen.getByRole('img').style.aspectRatio).toBe('800 / 400')
    fireEvent.load(screen.getByRole('img'))
    expect(screen.getByRole('img').style.aspectRatio).toBe('')
  })
})

describe('media fetch refusal', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('a refused file can be requested again without waiting for the timeout', async () => {
    const rig = scriptedSockets()
    const c = createSocketClient({
      storage: createMemoryStorage(),
      WebSocketImpl: rig.Impl,
      wsUrl: 'ws://scripted.invalid/ws',
      isOnline: () => true,
    })
    vi.stubGlobal('fetch', async () => new Response(null, { status: 410 }))
    try {
      await c.ensureDevice()
      await c.start({ pinned: true })
      const fetchFrames = () => rig.sent('media.fetch')
      const a = mk('file', 'text/csv', 'sheet.csv')
      render(
        <ClientProvider client={c}>
          <AttachmentView att={a} message={{ id: newId('m'), thread_id: 'general' } as never} onOpenImage={() => {}} />
        </ClientProvider>,
      )
      fireEvent.click(await screen.findByRole('button', { name: 'Load from your Mac' }))
      await waitFor(() => fetchFrames().length === 1, 4000, 'media.fetch sent')
      expect(await screen.findByTestId('media-fetching')).toBeTruthy()
      rig.push(mkFrame('error', { ref: fetchFrames()[0]?.id, code: 'bad_frame', message: 'File unavailable' }))
      await screen.findByTestId('media-failed')

      expect(screen.queryByTestId('media-fetching')).toBeNull()
      // no message row, no alarm: the refusal belongs to the chip alone
      expect(c.store.getState().messages).toEqual({})

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => fetchFrames().length === 2, 4000, 'asked again')
    } finally {
      c.close()
    }
  })
})
describe('old attachments', () => {
  const msg = { id: newId('m'), thread_id: 'general' } as unknown as MessageT

  type Listener = (f: { media_id: string }) => void
  function stubClient() {
    const listeners: Listener[] = []
    const asked: string[] = []
    const client = {
      store: createStore(() => ({})),
      onFrame: (type: string, l: Listener) => {
        if (type !== 'media.ready') return () => {}
        listeners.push(l)
        return () => void listeners.splice(listeners.indexOf(l), 1)
      },
      fetchMedia: (id: string) => void asked.push(id),
    } as unknown as TalosClient
    return {
      client,
      asked,
      ready: (id: string) => {
        for (const l of listeners.slice()) l({ media_id: id })
      },
    }
  }

  const flush = (ms = 0) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', async () => new Response(null, { status: 410 }))
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function view(att: AttachmentRefT, c: ReturnType<typeof stubClient>) {
    return render(
      <ClientProvider client={c.client}>
        <AttachmentView att={att} message={msg} onOpenImage={() => {}} />
      </ClientProvider>,
    )
  }

  it('waits for a tap even on a small file, then becomes a download link on media.ready', async () => {
    const c = stubClient()
    const att = mk('file', 'application/zip', 'report.zip')
    view(att, c)
    await flush()
    expect(c.asked).toEqual([])
    expect(screen.getByTestId('media-gone').textContent).toContain('report.zip is only on your Mac')
    fireEvent.click(screen.getByRole('button', { name: 'Load from your Mac' }))
    expect(c.asked).toEqual([att.media_id])
    expect(screen.getByTestId('media-fetching').textContent).toContain('from your Mac')
    expect(document.querySelector('a[download]')).toBeNull() // no dead link while it is out

    vi.stubGlobal('fetch', async () => new Response(null))
    act(() => c.ready(att.media_id))
    await flush()
    const a = document.querySelector('a[download]') as HTMLAnchorElement
    expect(a.getAttribute('href')).toBe(`/media/${att.media_id}?c=2`)
    expect(screen.queryByTestId('media-fetching')).toBeNull()
  })

  it('a silent server is asked for a file four times in a minute, and the file is back once it answers', async () => {
    const ask = vi.fn(async () => new Response(null, { status: 503 }))
    vi.stubGlobal('fetch', ask)
    view(mk('audio', 'audio/mp4', 'a.m4a'), stubClient())
    await flush(60_000)
    expect(ask).toHaveBeenCalledTimes(4)
    ask.mockResolvedValue(new Response(null))
    await flush(60_000)
    expect(screen.getByTestId('attachment-share').getAttribute('href')).toBeTruthy()
  })

  it('a 50 MB file is not called gone at 20 s: the client waits as long as the bridge may take', async () => {
    const c = stubClient()
    const size = 50 * 1024 * 1024
    const att = mk('file', 'application/zip', 'big.zip', size)
    view(att, c)
    await flush()
    expect(c.asked).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Load from your Mac' }))
    expect(c.asked).toEqual([att.media_id])
    await flush(MEDIA_FETCH_TIMEOUT_MS + 1)
    expect(screen.getByTestId('media-fetching')).toBeTruthy()
    expect(screen.queryByTestId('media-failed')).toBeNull()
    await flush(fetchTimeoutFor(size))
    expect(screen.getByTestId('media-failed')).toBeTruthy()
  })
})
