// @vitest-environment jsdom
import { Readable } from 'node:stream'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { expect, it, vi } from 'vitest'
import { findPdf, markPdf } from '../../src/features/threads/pdfFind.ts'

it('counts literal matches per page and marks the selected one across spans', async () => {
  const items = [{ str: 'A.B a.' }, { str: 'b' }]
  const streamTextContent = () => Readable.toWeb(Readable.from([{ items }]))
  const pdf = { numPages: 2, getPage: async () => ({ streamTextContent }) } as unknown as PDFDocumentProxy
  const report = vi.fn()
  await findPdf(pdf, 'a.b', new AbortController().signal, report)
  expect(report.mock.calls.flat()).toEqual([
    { page: 1, first: 0, count: 2 },
    { page: 2, first: 2, count: 2 },
  ])
  const box = new DOMParser().parseFromString('<span>A.B a.</span><span>b</span>', 'text/html').body
  const marks = markPdf(box, 'a.b')
  marks.select(1)
  expect([...box.querySelectorAll('mark[aria-current]')].map((m) => m.textContent)).toEqual(['a.', 'b'])
  marks.clear()
  expect(box.innerHTML).toBe('<span>A.B a.</span><span>b</span>')
})
