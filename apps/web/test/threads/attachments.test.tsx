import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { type AttachmentRefT, type MessageT, newId, RELAY_STORAGE_LOW } from '@talos-app/protocol'
import { FakeBridge, FakeRelay, mkFrame, waitFor } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentView, FileChip } from '../../src/features/threads/Attachments.tsx'
import { __resetAudioForTests } from '../../src/features/threads/audioPlayer.ts'
import { ImageViewer } from '../../src/features/threads/ImageViewer.tsx'
import { AUTO_REHYDRATE_MAX_BYTES, fetchTimeoutFor, MEDIA_FETCH_TIMEOUT_MS } from '../../src/features/threads/media.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { setup } from '../cards/helpers.tsx'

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
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }

  describe('download names keep an extension', () => {
    it('an html attachment named without an extension downloads as .html', async () => {
      await show(<FileChip att={mk({})} />)
      expect(screen.getByTestId('attachment-share').getAttribute('download')).toBe('WaterCooler Go full send (v2).html')
    })
  })
})

describe('image history', () => {
  afterEach(cleanup)
  afterEach(() => vi.unstubAllGlobals())

  it('Back from an image returns to its source and the next Back leaves the thread', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    )
    const client = setup()
    await client.sendMessage({
      threadId: 'general',
      text: 'Photo',
      attachments: [
        {
          name: 'photo.png',
          kind: 'image',
          mime: 'image/png',
          role: 'attachment',
          size: 10,
          media_id: newId('md'),
          sha256: 'a'.repeat(64),
        },
      ],
    })
    const router = createMemoryRouter(
      [
        { path: '/', element: <p>Home</p> },
        { path: '/t/:thread', element: <ThreadScreen /> },
      ],
      { initialEntries: ['/', '/t/general'] },
    )
    render(
      <ClientProvider client={client}>
        <RouterProvider router={router} />
      </ClientProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Open image photo.png' }))
    expect(await screen.findByTestId('image-viewer')).toBeTruthy()
    await act(() => router.navigate(-1))
    expect(router.state.location.pathname).toBe('/t/general')
    expect(screen.queryByTestId('image-viewer')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open image photo.png' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await act(() => router.navigate(-1))
    expect(router.state.location.pathname).toBe('/')
  })
})

describe('image viewer', () => {
  const att = {
    media_id: newId('md'),
    kind: 'image' as const,
    role: 'attachment' as const,
    mime: 'image/png',
    name: 'photo.png',
    size: 3,
    sha256: 'a'.repeat(64),
  }

  describe('ImageViewer', () => {
    beforeEach(() => {
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe() {}
          disconnect() {}
          unobserve() {}
        },
      )
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1000 })
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 800 })
      Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => 450 })
      Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, get: () => 300 })
    })
    afterEach(() => {
      cleanup()
      vi.unstubAllGlobals()
    })

    function open(onClose = vi.fn()) {
      const r = render(
        <ClientProvider client={createFakeClient()}>
          <ImageViewer att={att} onClose={onClose} />
        </ClientProvider>,
      )
      return { onClose, img: screen.getByAltText('photo.png') as HTMLImageElement, ...r }
    }

    it('closes on a click outside the image and on Escape, but not when clicking the image', () => {
      const { onClose, img } = open()
      img.getBoundingClientRect = () => ({ left: 100, right: 900, top: 100, bottom: 700 }) as DOMRect
      fireEvent.click(img, { clientX: 500, clientY: 400 })
      expect(onClose).not.toHaveBeenCalled()
      fireEvent.click(screen.getByTestId('image-stage'), { clientX: 5, clientY: 5 })
      expect(onClose).toHaveBeenCalledTimes(1)
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
      expect(onClose).toHaveBeenCalledTimes(2)
    })
    const fillRect = (el: HTMLElement) =>
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 100, 920, 613))

    function touch(type: string, x: number, y: number, timeStamp = 0, pointerId = 1) {
      const e = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true })
      for (const [k, value] of Object.entries({ timeStamp, pointerId, pointerType: 'touch' }))
        Object.defineProperty(e, k, { value })
      fireEvent(screen.getByTestId('image-stage'), e)
    }

    // Chromium follows a touch double tap with a synthetic dblclick; far-apart taps do not get one.
    function touchTap(x: number, y: number, dbl = false) {
      for (const type of ['pointerdown', 'pointerup', 'click', ...(dbl ? ['dblclick'] : [])]) touch(type, x, y)
    }

    it('a touch double tap in place zooms to 2x even though Chromium also fires dblclick', () => {
      const { img } = open()
      fillRect(img)
      touchTap(500, 400)
      touchTap(500, 400, true)
      expect(img.dataset.zoom).toBe('2')
    })

    it.each([
      ['far', 200, 900, '', 1],
      ['a quick flick up', -60, 60, '', 1],
      ['short and slow', 80, 900, '', 0],
      ['zoomed in', 200, 60, 'zoomed', 0],
      ['two fingers', 200, 60, 'two', 0],
    ])('a swipe, %s: closes the photo or leaves it', (_, dy, ms, how, closed) => {
      vi.stubGlobal('matchMedia', () => ({ matches: true })) // no flight to wait for
      const { onClose, img } = open()
      fillRect(img)
      if (how === 'zoomed') for (const dbl of [false, true]) touchTap(500, 400, dbl)
      touch('pointerdown', 500, 400, 1000)
      if (how === 'two') touch('pointerdown', 600, 400, 1000, 2)
      for (const k of [0.25, 0.5, 0.75, 1]) touch('pointermove', 500, 400 + dy * k, 1000 + ms * k)
      touch('pointerup', 500, 400 + dy, 1000 + ms)
      expect(onClose).toHaveBeenCalledTimes(closed)
    })
  })
})

// media.failed leftover from D4, and the ImageViewer failed line from #110/#111: when the Mac refuses a signed media.fetch
// ("not on this Mac", or the relay's mac_offline), the app used to drop the error and wait out the timeout (20 s + 2 s per
// MB). Now the refusal reaches the file's chip at once. The REAL socket client and the REAL components against FakeRelay;
// the Mac's answer is an `error{ref}` for the signed frame's id, exactly what the relay forwards to the asker.
describe('media failed', () => {
  const { WebSocket: NodeWebSocket } = createRequire(
    resolve(import.meta.dirname, '../../../../packages/testkit/package.json'),
  )('ws') as { WebSocket: typeof WebSocket }

  let relay: FakeRelay | undefined
  let client: SocketClient | undefined
  let bridge: FakeBridge | undefined
  const realFetch = globalThis.fetch

  beforeEach(() => {
    // the relay no longer holds any media: HEAD and GET answer 410, which is what makes the app ask the Mac
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) =>
      String(url).includes('/media/') ? new Response(null, { status: 410 }) : realFetch(url as string, init),
    )
  })
  afterEach(async () => {
    cleanup()
    vi.unstubAllGlobals()
    client?.close()
    await bridge?.close()
    bridge = undefined
    await relay?.stop()
  })

  async function start() {
    relay = await new FakeRelay().start()
    // the Mac is up (the relay answers mac_offline itself otherwise), so the fetch reaches it and its refusal is staged below
    bridge = await new FakeBridge({ relayWs: relay.wsBase, key: relay.bridgeKey }).connect()
    const c = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
      WebSocketImpl: NodeWebSocket,
    })
    client = c
    await c.ensureDevice()
    await c.start({ pinned: true })
    await waitFor(() => c.store.getState().connection === 'online', 4000, 'online')
    return c
  }

  const fetchFrames = () =>
    (relay as FakeRelay).frames
      .filter((f) => f.direction === 'from_app' && f.raw.type === 'media.fetch')
      .map((f) => f.raw)

  const att = (kind: AttachmentRefT['kind'], mime: string, name: string): AttachmentRefT => ({
    media_id: newId('md'),
    kind,
    role: 'attachment',
    mime,
    name,
    size: 2048,
    sha256: 'a'.repeat(64),
  })

  /** What the relay forwards when the Mac says "not on this Mac" (bridge/inbound.ts) or is offline (mac_offline). */
  const refuse = (ref: unknown, code = 'bad_frame', message = 'That file is no longer on your Mac.') =>
    (relay as FakeRelay).sendToApps(mkFrame('error', { ref: ref as string, code, message }) as never)

  const TIMEOUT = fetchTimeoutFor(2048)

  /**
   * Keeps the chip's own timeout from ever being scheduled: the timer is requested (counted, so the test can tell it was
   * armed) but nothing is set, so it can not fire. A chip that fails after this can only have failed because of the refusal.
   * No stopwatch and no clock: whether the timeout "would have been slower" is not what is asserted.
   */
  function withholdChipTimeout() {
    const realSetTimeout = globalThis.setTimeout
    const armed = { count: 0 }
    vi.stubGlobal('setTimeout', (fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
      if (ms === TIMEOUT) {
        armed.count++
        return 0 as unknown as ReturnType<typeof setTimeout>
      }
      return (realSetTimeout as (...a: unknown[]) => ReturnType<typeof setTimeout>)(fn, ms, ...rest)
    })
    return armed
  }

  describe('a refused media.fetch fails the chip at once', () => {
    it('a file chip: fetching, then failed the moment the Mac says no (the timeout never has to run), and Retry asks again', async () => {
      const c = await start()
      const armed = withholdChipTimeout()
      const a = att('file', 'text/csv', 'sheet.csv')
      render(
        <ClientProvider client={c}>
          <AttachmentView att={a} message={{ id: newId('m'), thread_id: 'general' } as never} onOpenImage={() => {}} />
        </ClientProvider>,
      )
      await waitFor(() => fetchFrames().length === 1, 4000, 'media.fetch sent')
      expect(await screen.findByTestId('media-fetching')).toBeTruthy()
      expect(armed.count).toBeGreaterThan(0) // control: the 22 s timeout was armed, and is held back
      refuse(fetchFrames()[0]?.id)
      const failed = await screen.findByTestId('media-failed')
      expect(failed.textContent).toContain("Couldn't load sheet.csv")
      expect(screen.queryByTestId('media-fetching')).toBeNull()
      // no message row, no alarm: the refusal belongs to the chip alone
      expect(c.store.getState().messages).toEqual({})

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => fetchFrames().length === 2, 4000, 'asked again')
    })
  })

  describe('the relay has no room for a file the Mac sent back (#2327)', () => {
    const full = (ref: unknown) => refuse(ref, RELAY_STORAGE_LOW.error, RELAY_STORAGE_LOW.message)
    const CASES: Array<[string, AttachmentRefT]> = [
      ['file chip', att('file', 'text/csv', 'old.csv')],
      ['image', att('image', 'image/png', 'old.png')],
      ['video', att('video', 'video/mp4', 'old.mp4')],
      ['voice note', { ...att('audio', 'audio/mp4', 'old.m4a'), role: 'voice_reply' }],
      ['text file', att('file', 'text/plain', 'old.txt')],
      ['markdown file', att('file', 'text/markdown', 'old.md')],
      ['page', att('file', 'text/html', 'old.html')],
      ['PDF', att('file', 'application/pdf', 'old.pdf')],
    ]
    it.each(CASES)(
      '%s: says so, never that the Mac is offline or the file is gone; the next refusal is told apart',
      async (_k, a) => {
        const c = await start()
        withholdChipTimeout()
        const { container } = render(
          <ClientProvider client={c}>
            <AttachmentView
              att={a}
              message={{ id: newId('m'), thread_id: 'general' } as never}
              onOpenImage={() => {}}
            />
          </ClientProvider>,
        )
        const poke = () => {
          const el = container.querySelector('img, audio')
          if (el) fireEvent.error(el)
        }
        poke()
        await waitFor(() => fetchFrames().length === 1, 4000, 'media.fetch sent')
        full(fetchFrames()[0]?.id)
        const line = await screen.findByTestId('media-failed')
        expect(line.textContent).toContain(RELAY_STORAGE_LOW.message)
        expect(line.textContent).not.toMatch(/offline|gone|expired/)

        fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0] as HTMLElement)
        poke()
        await waitFor(() => fetchFrames().length === 2, 4000, 'asked again')
        refuse(fetchFrames()[1]?.id)
        const again = await screen.findByTestId('media-failed')
        expect(again.textContent).toContain('Your Mac may be offline, or the file is gone.')
        expect(again.textContent).not.toContain(RELAY_STORAGE_LOW.message)
      },
    )
  })
})

// #1926: what the app says, and whether it asks the Mac, for every answer the relay can give about a file that did not load.
describe('media load error', () => {
  /** Longer than one question to the relay plus the pause after it, shorter than the wait for the Mac. */
  const ROUND_MS = 11_000
  const BLAMES = /Mac|gone|no longer|asleep|offline/i

  type Answer = number | 'reject' | 'hang'
  let answer: Answer
  let heads = 0

  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    __resetAudioForTests()
    answer = 200
    heads = 0
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
      heads++
      if (answer === 'reject') return Promise.reject(new TypeError('Failed to fetch'))
      if (answer === 'hang')
        return new Promise((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        )
      return Promise.resolve(new Response(null, { status: answer }))
    })
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event('play'))
      return Promise.resolve()
    })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event('pause'))
    })
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  })
  afterEach(() => {
    cleanup()
    __resetAudioForTests()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const wait = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

  const SURFACES = [
    { name: 'image card', prefix: 'media', kind: 'image', mime: 'image/heic', file: 'IMG_2041.heic' },
    { name: 'voice note', prefix: 'media', kind: 'voice_note', mime: 'audio/webm', file: 'note.webm' },
    { name: 'full-screen viewer', prefix: 'viewer', kind: 'image', mime: 'image/heic', file: 'IMG_2041.heic' },
  ] as const

  function mount(s: (typeof SURFACES)[number], messageId = newId('m'), mediaId = newId('md')) {
    const asked: string[] = []
    const client = Object.assign(createFakeClient(), { fetchMedia: (id: string) => void asked.push(id) })
    const att: AttachmentRefT = {
      media_id: mediaId,
      kind: s.kind,
      role: 'attachment',
      mime: s.mime,
      name: s.file,
      size: 2048,
      sha256: 'a'.repeat(64),
    }
    const r = render(
      <ClientProvider client={client}>
        {s.prefix === 'viewer' ? (
          <ImageViewer att={att} onClose={() => {}} />
        ) : (
          <AttachmentView att={att} message={{ id: messageId, thread_id: 'general' } as never} onOpenImage={() => {}} />
        )}
      </ClientProvider>,
    )
    const el = () =>
      s.kind === 'image' ? screen.queryByAltText(s.file) : document.querySelector<HTMLElement>('audio[data-probe]')
    const fail = async (ms = 0) => {
      fireEvent.error(el() as HTMLElement)
      await wait(ms)
    }
    const ready = () => act(() => client.emit('media.ready', { media_id: mediaId } as never))
    const line = (state: string) => screen.queryByTestId(`${s.prefix}-${state}`)
    return { asked, fail, ready, line, src: () => el()?.getAttribute('src'), unmount: r.unmount }
  }

  describe.each(SURFACES)('$name: a load error', (s) => {
    it('the relay holds the file: loads it once more, then says it did not open here, and never asks the Mac', async () => {
      const m = mount(s)
      const first = m.src()
      await m.fail()
      expect(m.src()).toBeTruthy()
      expect(m.src()).not.toBe(first)
      expect(m.line('unopened')).toBeNull()
      await m.fail()
      expect(m.line('unopened')?.textContent).toContain('open it on another device')
      expect(m.line('unopened')?.textContent).not.toMatch(BLAMES)
      // that was an answer: nothing goes on in the background
      heads = 0
      await wait(2 * ROUND_MS)
      expect(heads).toBe(0)
      expect(m.line('unopened')).toBeTruthy()
      expect(m.asked).toHaveLength(0)
    })

    it.each([404, 410])('the relay answers %i: asks the Mac once', async (status) => {
      answer = status
      const m = mount(s)
      await m.fail()
      expect(m.line('fetching')).toBeTruthy()
      expect(m.asked).toHaveLength(1)
    })

    it.each<Answer>(['reject', 'hang', 401, 429, 500, 503])(
      'no usable answer (%s): blames neither the Mac nor the file, and loads by itself once the relay answers',
      async (a) => {
        answer = a
        const m = mount(s)
        const first = m.src()
        await m.fail(ROUND_MS)
        expect(m.line('unopened')?.textContent).not.toMatch(BLAMES)
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
        answer = 200
        await wait(ROUND_MS)
        expect(m.line('unopened')).toBeNull()
        expect(m.src()).toBeTruthy()
        expect(m.src()).not.toBe(first)
        expect(m.asked).toHaveLength(0)
      },
    )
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

    it('says it failed when the Mac never answers, and Retry asks again', async () => {
      stubRelay()
      const c = stubClient()
      const att = mk('file', 'text/csv', 'sheet.csv')
      view(att, c)
      await flush()
      expect(screen.getByTestId('media-fetching')).toBeTruthy()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(fetchTimeoutFor(2048) + 1)
      })
      expect(screen.getByTestId('media-failed').textContent).toContain("Couldn't load sheet.csv")
      expect(screen.queryByTestId('media-fetching')).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await flush()
      expect(c.asked).toEqual([att.media_id, att.media_id])
      expect(screen.getByTestId('media-fetching')).toBeTruthy()
    })

    it('a file the relay still has is an ordinary link and the Mac is never asked', async () => {
      const relay = stubRelay()
      const c = stubClient()
      const att = mk('file', 'application/zip', 'fresh.zip')
      relay.back.add(att.media_id)
      view(att, c)
      await flush()
      expect(document.querySelector('a[download]')).not.toBeNull()
      expect(c.asked).toEqual([])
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
