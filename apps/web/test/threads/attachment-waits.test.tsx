import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentView } from '../../src/features/threads/Attachments.tsx'
import { pdfViewerUrl } from '../../src/features/threads/media.ts'
import { PdfRoute } from '../../src/features/threads/PdfPreview.tsx'
import { ShareButton } from '../../src/features/threads/ShareButton.tsx'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

vi.mock('../../src/features/threads/pdfDocument.ts', () => ({
  AnnotationMode: { DISABLE: 0 },
  openPdf: () => ({ destroy: async () => {}, promise: new Promise(() => {}) }),
}))

describe('pdf viewer gone', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const MB = 1_048_576

  async function openGone(entry: (id: string) => string) {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 410 })),
    )
    const client = { onFrame: () => () => {}, fetchMedia: () => {} } as unknown as TalosClient
    const id = newId('md')
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[entry(id)]}>
          <Routes>
            <Route path="/pdf/:id" element={<PdfRoute />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    fireEvent.click(screen.getByText('Load from your Mac'))
  }

  it('a 410 viewer opened with the size in its link still waits for the Mac past the 20 s base wait', async () => {
    await openGone((id) => pdfViewerUrl(id, 30 * MB))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000)
    })
    expect(screen.queryByTestId('media-failed')).toBeNull()
    expect(screen.getByTestId('media-fetching')).toBeTruthy()
    // 20 s + 2 s per MB = 80 s for 30 MB: after that it does give up
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(screen.getByTestId('media-failed')).toBeTruthy()
  })
})

// #2299: a relay that did not answer (the network is down) says nothing about the file, so no attachment may say it has
// expired or blame the Mac. The relay is asked again until it answers.
describe('media gate no answer', () => {
  /** Longer than one question to the relay plus the pause after it, shorter than the wait for the Mac. */
  const ROUND_MS = 11_000

  type Answer = number | 'reject' | 'hang'
  const SILENT: Answer[] = ['reject', 'hang', 401, 429, 500, 503]
  let answer: Answer
  let heads = 0

  beforeEach(() => {
    vi.useFakeTimers()
    answer = 'reject'
    heads = 0
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
      if (init?.method !== 'HEAD') return Promise.resolve(new Response('text', { status: 200 }))
      heads++
      if (answer === 'reject') return Promise.reject(new TypeError('Failed to fetch'))
      if (answer === 'hang')
        return new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        )
      return Promise.resolve(new Response(null, { status: answer }))
    })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const wait = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

  function mount(
    kind: AttachmentRefT['kind'],
    mime: string,
    name: string,
    how: 'thread' | 'viewer' | 'pdf' = 'thread',
  ) {
    const asked: string[] = []
    const client = Object.assign(createFakeClient(), { fetchMedia: (id: string) => void asked.push(id) })
    const att: AttachmentRefT = {
      media_id: newId('md'),
      kind,
      role: 'attachment',
      mime,
      name,
      size: 2048,
      sha256: 'a'.repeat(64),
    }
    const r = render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[`/pdf/${att.media_id}`]}>
          {how === 'viewer' ? (
            <ShareButton att={att} floating />
          ) : how === 'pdf' ? (
            <Routes>
              <Route path="/pdf/:id" element={<PdfRoute />} />
            </Routes>
          ) : (
            <AttachmentView
              att={att}
              message={{ id: newId('m'), thread_id: 'general', attachments: [att] } as never}
              onOpenImage={() => {}}
            />
          )}
        </MemoryRouter>
      </ClientProvider>,
    )
    const ready = () => act(() => client.emit('media.ready', { media_id: att.media_id } as never))
    return { asked, ready, unmount: r.unmount }
  }

  describe.each([
    { where: 'under an image card', how: 'thread', id: 'attachment-share' },
    { where: 'over the image viewer', how: 'viewer', id: 'viewer-save' },
  ] as const)('the Download control $where', ({ how, id }) => {
    const open = () => mount('image', 'image/png', 'photo.png', how)
    const control = () => screen.getByTestId(id)

    it.each(SILENT)(
      'no usable answer (%s): a neutral line, and Download by itself once the relay answers',
      async (a) => {
        answer = a
        const m = open()
        await wait(ROUND_MS)
        expect(screen.getByRole('alert').textContent).toMatch(/Couldn't open photo\.png/)
        expect(control().textContent).toBe('Try again')
        expect(control().getAttribute('href')).toBeNull()
        answer = 200
        await wait(ROUND_MS)
        expect(screen.queryByRole('alert')).toBeNull()
        expect(control().textContent).toBe('Download')
        expect(control().getAttribute('href')).toContain('/media/')
        expect(m.asked).toHaveLength(0)
        heads = 0
        await wait(2 * ROUND_MS)
        expect(heads).toBe(0)
      },
    )
  })

  describe.each([
    { name: 'file chip', kind: 'file', mime: 'application/zip', file: 'x.zip', how: 'thread' },
    { name: 'PDF chip', kind: 'file', mime: 'application/pdf', file: 'x.pdf', how: 'thread' },
    { name: 'PDF page', kind: 'file', mime: 'application/pdf', file: 'x.pdf', how: 'pdf' },
    { name: 'text card', kind: 'file', mime: 'text/plain', file: 'x.txt', how: 'thread' },
    { name: 'markdown card', kind: 'file', mime: 'text/markdown', file: 'x.md', how: 'thread' },
    { name: 'HTML card', kind: 'html', mime: 'text/html', file: 'x.html', how: 'thread' },
    { name: 'video', kind: 'video', mime: 'video/mp4', file: 'x.mp4', how: 'thread' },
  ] as const)('$name with the network down', ({ kind, mime, file, how }) => {
    it('says so neutrally with Retry and no dead link, and loads by itself when the relay answers', async () => {
      const m = mount(kind, mime, file, how)
      await wait()
      const line = screen.getByTestId('media-unopened')
      expect(line.textContent).toContain("Couldn't open")
      expect(document.body.textContent).not.toMatch(/expired|Your Mac|gone|offline/i)
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
      expect(document.querySelector('a[download], iframe, video')).toBeNull()
      answer = 200
      await wait(ROUND_MS)
      expect(screen.queryByTestId('media-unopened')).toBeNull()
      expect(document.querySelector('a[download], iframe, video')).toBeTruthy()
      expect(m.asked).toHaveLength(0)
    })
  })
})
