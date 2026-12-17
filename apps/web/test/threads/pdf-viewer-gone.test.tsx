// @vitest-environment jsdom
import { newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { pdfViewerUrl } from '../../src/features/threads/media.ts'
import { PdfRoute } from '../../src/features/threads/PdfPreview.tsx'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'

vi.mock('../../src/features/threads/pdfDocument.ts', () => ({
  AnnotationMode: { DISABLE: 0 },
  openPdf: () => ({ destroy: async () => {}, promise: new Promise(() => {}) }),
}))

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

it('a link with no usable size keeps the 20 s wait (a junk size never widens it)', async () => {
  await openGone((id) => `/pdf/${id}?size=-5`)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(21_000)
  })
  expect(screen.getByTestId('media-failed')).toBeTruthy()
})

it('pdfViewerUrl carries only a positive whole size', () => {
  expect(pdfViewerUrl('md_x', 123)).toBe('/pdf/md_x?size=123')
  expect(pdfViewerUrl('md_x')).toBe('/pdf/md_x')
  expect(pdfViewerUrl('md_x', 0)).toBe('/pdf/md_x')
  expect(pdfViewerUrl('md_x', 1.5)).toBe('/pdf/md_x')
})
