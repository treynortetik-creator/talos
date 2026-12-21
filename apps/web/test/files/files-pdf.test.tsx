import { fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

vi.mock('../../src/features/threads/PdfPreview.tsx', () => ({
  PdfPreview: ({ url, name }: { url: string; name: string }) => (
    <div data-testid="pdf" data-url={url} data-name={name} />
  ),
}))

afterEach(() => vi.unstubAllGlobals())

function headStatus(status: number) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status })),
  )
}

it('opens a PDF in the page viewer from its Files row', async () => {
  headStatus(200)
  renderWith(<ThreadFilesScreen />, setup(), '/files?t=general')
  fireEvent.click(await screen.findByRole('treeitem', { name: 'reports' }))
  fireEvent.click(await screen.findByRole('treeitem', { name: 'q3.pdf' }))
  const pdf = await screen.findByTestId('pdf')
  expect(pdf.getAttribute('data-url')).toMatch(/^\/media\/md_files_q3_pdf/)
  expect(pdf.getAttribute('data-name')).toBe('q3.pdf')
})

it('a PDF the relay no longer holds says so with a way back, not a blank preview', async () => {
  headStatus(410)
  renderWith(<ThreadFilesScreen />, setup(), '/files?t=general')
  fireEvent.click(await screen.findByRole('treeitem', { name: 'reports' }))
  fireEvent.click(await screen.findByRole('treeitem', { name: 'q3.pdf' }))
  expect(await screen.findByText(/from your Mac|only on your Mac/)).toBeTruthy()
  expect(screen.queryByTestId('pdf')).toBeNull()
})

it('names an Office document plainly instead of previewing it', async () => {
  renderWith(<ThreadFilesScreen />, setup(), '/files?t=general')
  fireEvent.click(await screen.findByRole('treeitem', { name: 'reports' }))
  fireEvent.click(await screen.findByRole('treeitem', { name: 'deck.pptx' }))
  expect(await screen.findByText(/can't preview Word, Excel or PowerPoint/)).toBeTruthy()
  expect(screen.queryByTestId('pdf')).toBeNull()
})
