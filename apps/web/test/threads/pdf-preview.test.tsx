// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { PdfPreview } from '../../src/features/threads/PdfPreview.tsx'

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
