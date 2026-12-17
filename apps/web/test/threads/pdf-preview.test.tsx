// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { PdfPreview } from '../../src/features/threads/PdfPreview.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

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

it('leaves navigation keys to the composer when it has focus', async () => {
  render(
    <>
      <PdfPreview url="/notes.pdf" name="notes.pdf" />
      <textarea aria-label="Message" />
    </>,
  )
  const counter = await screen.findByText('1 / 3')
  const composer = screen.getByRole('textbox')
  composer.focus()
  expect(fireEvent.keyDown(composer, { key: 'ArrowRight' })).toBe(true)
  expect(counter.textContent).toBe('1 / 3')
})
