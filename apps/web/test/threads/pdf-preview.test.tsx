// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { PdfPreview, PdfRoute } from '../../src/features/threads/PdfPreview.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

vi.mock('../../src/features/threads/pdfDocument.ts', () => ({
  AnnotationMode: { DISABLE: 0 },
  openPdf: (url: string, onLocked: (wrong: boolean, unlock: (password: string) => void) => void) => ({
    destroy: async () => {},
    promise: new Promise<void>((resolve) => {
      if (url !== '/locked.pdf') return resolve()
      const unlock = (password: string) => (password === 'open-sesame' ? resolve() : onLocked(true, unlock))
      onLocked(false, unlock)
    }).then(() => ({
      numPages: 3,
      getPage: async () => ({
        getViewport: () => ({ width: 600, height: 800 }),
        render: () => ({ promise: Promise.resolve(), cancel() {} }),
      }),
    })),
  }),
}))

afterEach(cleanup)

it.each(['expanded', 'standalone'])('turns pages with the keyboard in the %s PDF viewer', async (view) => {
  const user = userEvent.setup()
  const inline = view === 'expanded'
  // the inline card has a Pin in Library button, which needs the client that keeps the pins
  render(
    <ClientProvider client={createFakeClient()}>
      <PdfPreview url="/notes.pdf" name="notes.pdf" id={inline ? 'notes' : undefined} />
    </ClientProvider>,
  )
  if (inline) await user.click(screen.getByRole('button', { name: 'Expand notes.pdf' }))
  const counter = await screen.findByText('1 / 3')

  await user.keyboard('{ArrowRight}')
  expect(counter.textContent).toBe('2 / 3')
  await user.click(await screen.findByRole('img', { name: 'notes.pdf, page 2' }))
  await user.keyboard('{ArrowDown}')
  expect(counter.textContent).toBe('3 / 3')
  await user.keyboard('{PageDown}')
  expect(counter.textContent).toBe('3 / 3')
  await user.keyboard('{ArrowLeft}')
  expect(counter.textContent).toBe('2 / 3')
  await user.keyboard('{ArrowUp}')
  expect(counter.textContent).toBe('1 / 3')
  await user.keyboard('{PageUp}')
  expect(counter.textContent).toBe('1 / 3')
  await user.keyboard('{PageDown}')
  expect(counter.textContent).toBe('2 / 3')
  await user.keyboard('{PageUp}')
  expect(counter.textContent).toBe('1 / 3')
})

it('a link to a PDF that cannot be one still has a way back', () => {
  render(
    <MemoryRouter initialEntries={['/pdf/not-a-file']}>
      <Routes>
        <Route path="/pdf/:id" element={<PdfRoute />} />
      </Routes>
    </MemoryRouter>,
  )
  expect(screen.getByRole('status').textContent).toBe('PDF unavailable')
  expect(screen.getByRole('link', { name: 'Back to Talos' }).getAttribute('href')).toBe('/')
})

it('asks for the password of a locked PDF and never stores, sends or logs it', async () => {
  const user = userEvent.setup()
  const fetched = vi.spyOn(globalThis, 'fetch')
  const stored = vi.spyOn(Storage.prototype, 'setItem')
  const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m))
  render(<PdfPreview url="/locked.pdf" name="locked.pdf" />)

  await user.type(await screen.findByLabelText('File password'), 'wrong-one{Enter}')
  expect((await screen.findByRole('alert')).textContent).toBe('Incorrect password. Try again.')
  const field = screen.getByLabelText<HTMLInputElement>('File password')
  expect(field.value).toBe('')
  expect(field.name).toBe('')
  await user.type(field, 'open-sesame')
  await user.click(screen.getByRole('button', { name: 'Unlock' }))
  await screen.findByText('1 / 3')

  const seen = JSON.stringify([fetched, stored, ...logs].map((spy) => spy.mock.calls))
  for (const text of [seen, document.documentElement.outerHTML, location.href]) {
    expect(text).not.toMatch(/wrong-one|open-sesame/)
  }
  vi.restoreAllMocks()
})
