// @vitest-environment jsdom
import { newId } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { PdfRoute } from '../../src/features/threads/PdfPreview.tsx'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'

const LOAD_MS = 30_000 // a 30 MB PDF on a ~8 Mbit/s phone link
vi.mock('../../src/features/threads/pdfDocument.ts', () => ({
  AnnotationMode: { DISABLE: 0 },
  openPdf: () => ({
    destroy: async () => {},
    promise: new Promise((resolve) =>
      setTimeout(
        () =>
          resolve({
            numPages: 3,
            getPage: async () => ({
              getViewport: () => ({ width: 600, height: 800 }),
              render: () => ({ promise: Promise.resolve(), cancel() {} }),
            }),
          }),
        LOAD_MS,
      ),
    ),
  }),
}))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('the /pdf/:id viewer waits for a big PDF as long as the inline preview would', async () => {
  vi.useFakeTimers()
  const size = 30 * 1_048_576
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 200, headers: { 'content-length': String(size) } })),
  )
  const client = { onFrame: () => () => {}, fetchMedia: () => {} } as unknown as TalosClient
  const id = newId('md')
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={[`/pdf/${id}`]}>
        <Routes>
          <Route path="/pdf/:id" element={<PdfRoute />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
  for (let t = 0; t < LOAD_MS + 2_000; t += 500) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
  }
  expect(screen.queryByText('Preview unavailable')).toBeNull()
  expect(screen.getByText('1 / 3')).toBeTruthy()
})
