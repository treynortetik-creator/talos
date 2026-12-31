// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { NearContext } from '../../src/features/threads/media.ts'
import { PdfPreview } from '../../src/features/threads/PdfPreview.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

const destroy = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../../src/features/threads/pdfDocument.ts', () => ({
  AnnotationMode: { DISABLE: 0 },
  openPdf: (url: string, onLocked: (wrong: boolean, unlock: (password: string) => void) => void) => ({
    destroy,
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
it('lets go of a PDF far from view, and draws it again on return', async () => {
  const client = setup()
  const at = (near: boolean) => (
    <ClientProvider client={client}>
      <NearContext.Provider value={{ near, seen: true }}>
        <PdfPreview url="/a.pdf" id="md_1" name="a.pdf" />
      </NearContext.Provider>
    </ClientProvider>
  )
  const { rerender } = render(at(true))
  const page = (await screen.findByRole('img', { name: 'a.pdf, page 1' })) as HTMLCanvasElement
  expect(page.width).toBeGreaterThan(0)
  rerender(at(false))
  expect([destroy.mock.calls.length, page.width, screen.queryByRole('img')]).toEqual([1, 0, null])
  rerender(at(true))
  await screen.findByRole('img', { name: 'a.pdf, page 1' })
  client.close()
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
