// A .csv or .tsv opened under Files reads as a table (the same parser and table as a reply's attachment card), with the raw text
// one press away; a partly-read file says so and never shows a half-read record.
import { fireEvent, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { parseCsv, parseDelimited } from '../../src/features/threads/textFile.ts'
import type { FilesClient, FilesFile } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

function Pane() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

function open(name: string, chunks: string[]) {
  const files: FilesClient = {
    list: async (threadId, path) =>
      ({ threadId, path, entries: [{ name, kind: 'file', size: 99 }], truncated: false }) as never,
    read: async (threadId, path, offset) => {
      const i = offset === 0 ? 0 : 1
      return {
        threadId,
        path,
        kind: 'text',
        size: 99,
        mtime: '2026-11-11T10:00:00.000Z',
        text: chunks[i],
        offset,
        nextOffset: i + 1 < chunks.length ? 10 : null,
        truncated: false,
      } satisfies FilesFile
    },
  }
  const c = setup()
  Object.defineProperty(c, 'files', { value: files, configurable: true })
  renderWith(<Pane />, c)
}

it('parses a quoted empty final record as a row (#843)', () => {
  expect(parseCsv('value\npresent\n""')).toEqual([['value'], ['present'], ['']])
})

it('parses tab-separated text', () => {
  expect(parseDelimited('a\tb\n1\t2\n', '\t')).toEqual([
    ['a', 'b'],
    ['1', '2'],
  ])
})

it('on a partial read drops the unfinished record, even inside a quoted field', () => {
  expect(parseDelimited('a,b\n1,2\n3,"x\ny', ',', true)).toEqual([
    ['a', 'b'],
    ['1', '2'],
  ])
  expect(parseDelimited('a,b\n1,2\n3,"x\ny', ',')).toBeNull()
})

it('shows a .tsv under Files as a table with a raw toggle', async () => {
  open('data.tsv', ['name\tn\nann\t1\n'])
  fireEvent.click(await screen.findByRole('treeitem', { name: 'data.tsv' }))
  const table = await screen.findByTestId('text-table')
  expect(Array.from(table.querySelectorAll('tbody tr'), (r) => r.textContent)).toEqual(['ann1'])
  fireEvent.click(screen.getByRole('button', { name: 'Show raw text' }))
  expect(screen.queryByTestId('text-table')).toBeNull()
})

it('labels a partly-read .csv and keeps a quoted field crossing the page out of the table until the next page', async () => {
  open('big.csv', ['a,b\n1,2\n3,"x\ny', '"\n'])
  fireEvent.click(await screen.findByRole('treeitem', { name: 'big.csv' }))
  const table = await screen.findByTestId('text-table')
  expect(table.querySelectorAll('tbody tr').length).toBe(1)
  expect(screen.getByText('Partial data: more of this file is not loaded yet.')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  await screen.findByText('x y')
  expect((await screen.findByTestId('text-table')).querySelectorAll('tbody tr').length).toBe(2)
  expect(screen.queryByText(/Partial data/)).toBeNull()
})
