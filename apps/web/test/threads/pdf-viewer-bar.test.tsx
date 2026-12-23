// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { PdfRoute } from '../../src/features/threads/PdfPreview.tsx'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'

vi.mock('../../src/features/threads/pdfDocument.ts', () => ({
  AnnotationMode: { DISABLE: 0 },
  openPdf: () => ({
    destroy: async () => {},
    promise: Promise.resolve({
      numPages: 3,
      getPage: async () => ({
        getViewport: () => ({ width: 600, height: 800 }),
        render: () => ({ promise: Promise.resolve(), cancel() {} }),
      }),
    }),
  }),
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function open(id: string, headers: Record<string, string> = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 200, headers })),
  )
  const client = { onFrame: () => () => {}, fetchMedia: () => {} } as unknown as TalosClient
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={[`/pdf/${id}`]}>
        <Routes>
          <Route path="/pdf/:id" element={<PdfRoute />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
}

it('gives a bad link the same bar with a way back', () => {
  open('not-a-file')
  expect(screen.getByRole('status').textContent).toBe('PDF unavailable')
  expect(screen.getByRole('link', { name: 'Back to Talos' }).getAttribute('href')).toBe('/')
  expect(screen.getByRole('heading', { name: 'PDF' }).closest('header')).toBeTruthy()
  expect(screen.queryByRole('link', { name: 'Download' })).toBeNull()
})
