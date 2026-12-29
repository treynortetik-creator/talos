import { type AttachmentRefT, type MessageT, newId } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentView, FileChip } from '../../src/features/threads/Attachments.tsx'
import { AUTO_REHYDRATE_MAX_BYTES, fetchTimeoutFor, MEDIA_FETCH_TIMEOUT_MS } from '../../src/features/threads/media.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { scriptedSockets } from '../helpers/scripted-socket.ts'

// A stored name with no extension (older attachments, or a title the agent gave) must still download as the file it is:
// the download attribute carries the extension the mime calls for. Real FileChip and real video fallback.
describe('download name ext', () => {
  const mk = (over: Partial<AttachmentRefT>): AttachmentRefT => ({
    media_id: newId('md'),
    kind: 'file',
    role: 'attachment',
    mime: 'text/html',
    name: 'WaterCooler Go full send (v2)',
    size: 2048,
    sha256: 'a'.repeat(64),
    ...over,
  })
  const client = { onFrame: () => () => {}, fetchMedia: () => {} } as unknown as TalosClient

  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 200 })),
    )
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  async function show(el: ReactElement) {
    render(<ClientProvider client={client}>{el}</ClientProvider>)
    await screen.findByTestId('attachment-share')
  }

  describe('download names keep an extension', () => {
    it('an html attachment named without an extension downloads as .html', async () => {
      await show(<FileChip att={mk({})} />)
      expect(screen.getByTestId('attachment-share').getAttribute('download')).toBe('WaterCooler Go full send (v2).html')
    })
  })
})

describe('media fetch refusal', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })
  const att = (kind: AttachmentRefT['kind'], mime: string, name: string): AttachmentRefT => ({
    media_id: newId('md'),
    kind,
    role: 'attachment',
    mime,
    name,
    size: 2048,
    sha256: 'a'.repeat(64),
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
      const a = att('file', 'text/csv', 'sheet.csv')
      render(
        <ClientProvider client={c}>
          <AttachmentView att={a} message={{ id: newId('m'), thread_id: 'general' } as never} onOpenImage={() => {}} />
        </ClientProvider>,
      )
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
// D4: files and HTML cards past the relay's 7-day buffer ask the Mac (signed media.fetch), wait a bounded time, and say
// truthfully when it does not come back. The relay is a fetch stub that answers 410 until `media.ready`; the client is a
// stub that records `fetchMedia` and lets the test fire frames, so this runs the real components and hooks.
describe('old attachments', () => {
  const mk = (kind: AttachmentRefT['kind'], mime: string, name: string, size = 2048): AttachmentRefT => ({
    media_id: newId('md'),
    kind,
    role: 'attachment',
    mime,
    name,
    size,
    sha256: 'a'.repeat(64),
  })
  const msg = { id: newId('m'), thread_id: 'general' } as unknown as MessageT

  type Listener = (f: { media_id: string }) => void
  function stubClient() {
    const listeners: Listener[] = []
    const asked: string[] = []
    const client = {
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

  /** The relay: 410 for everything until `back` holds the id, then 200. Counts probes. */
  function stubRelay() {
    const back = new Set<string>()
    const probes: string[] = []
    const inits: (RequestInit | undefined)[] = []
    const fetchStub = vi.fn(async (url: string, init?: RequestInit) => {
      probes.push(`${init?.method} ${url}`)
      inits.push(init)
      const id = /md_[0-9A-Z]+/.exec(url)?.[0] ?? ''
      return new Response(null, { status: back.has(id) ? 200 : 410 })
    })
    vi.stubGlobal('fetch', fetchStub)
    return { back, probes, inits }
  }

  const flush = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
  }

  beforeEach(() => vi.useFakeTimers())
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

  describe('file chip past the relay buffer', () => {
    it('asks the Mac, shows it is loading, and becomes a real download link on media.ready', async () => {
      const relay = stubRelay()
      const c = stubClient()
      const att = mk('file', 'application/zip', 'report.zip')
      view(att, c)
      await flush()
      expect(c.asked).toEqual([att.media_id])
      expect(screen.getByTestId('media-fetching').textContent).toContain('from your Mac')
      expect(document.querySelector('a[download]')).toBeNull() // no dead link while it is out

      relay.back.add(att.media_id)
      act(() => c.ready(att.media_id))
      await flush()
      const a = document.querySelector('a[download]') as HTMLAnchorElement
      expect(a.getAttribute('href')).toBe(`/media/${att.media_id}?c=2`)
      expect(screen.queryByTestId('media-fetching')).toBeNull()
    })
  })

  describe('big files wait for a tap; the timeout grows with the size', () => {
    it('a file over the auto limit is not asked for on render; "Load from your Mac" asks', async () => {
      stubRelay()
      const c = stubClient()
      const att = mk('file', 'application/zip', 'huge.zip', AUTO_REHYDRATE_MAX_BYTES + 1)
      view(att, c)
      await flush()
      expect(c.asked).toEqual([])
      expect(screen.getByTestId('media-gone').textContent).toContain('huge.zip is only on your Mac')
      fireEvent.click(screen.getByRole('button', { name: 'Load from your Mac' }))
      await flush()
      expect(c.asked).toEqual([att.media_id])
      expect(screen.getByTestId('media-fetching')).toBeTruthy()
    })

    it('a 50 MB file is not called gone at 20 s: the client waits as long as the bridge may take', async () => {
      stubRelay()
      const c = stubClient()
      const size = 50 * 1024 * 1024
      const att = mk('file', 'application/zip', 'big.zip', size)
      view(att, c)
      await flush()
      fireEvent.click(screen.getByRole('button', { name: 'Load from your Mac' }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MEDIA_FETCH_TIMEOUT_MS + 1)
      })
      expect(screen.getByTestId('media-fetching')).toBeTruthy()
      expect(screen.queryByTestId('media-failed')).toBeNull()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(fetchTimeoutFor(size))
      })
      expect(screen.getByTestId('media-failed')).toBeTruthy()
    })
  })
})
