// A ZIP opened under Thread files: its folders and files in a table, with name, size and date, and folders to step into. Read only.
import { fireEvent, screen, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { toFilesFile } from '../../src/lib/socketFiles.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

const modified = '2026-03-14T00:30:00'
const file = (path: string, size = 0) => ({ path, dir: false, size, modified })
const answer = (over: Record<string, unknown>) =>
  toFilesFile(
    {
      thread_id: 'general',
      path: 'trip.zip',
      kind: 'zip',
      size: 900,
      mtime: '2026-11-11T10:00:00.000Z',
      truncated: false,
      more: 0,
      ...over,
    },
    'general',
    'trip.zip',
  )

function Pane() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}
async function open(over: Record<string, unknown>) {
  const c = setup()
  const files = {
    list: async (threadId: string, path: string) => ({
      threadId,
      root: '/Users/alex/work',
      path,
      entries: [{ name: 'trip.zip', kind: 'file' as const, size: 900 }],
      more: 0,
    }),
    read: async () => answer(over),
  }
  Object.defineProperty(c, 'files', { value: files, configurable: true })
  renderWith(<Pane />, c)
  fireEvent.click(await screen.findByRole('treeitem', { name: 'trip.zip' }))
}
const rows = () =>
  within(screen.getByRole('table', { name: 'Files in this ZIP' }))
    .getAllByRole('row')
    .slice(1)
    .map((r) =>
      within(r)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    )

it('lists a ZIP with folders first, and steps into a folder and back out', async () => {
  await open({
    entries: [file('b10.txt', 2048), file('b9.txt', 5), file('photos/sea/one.jpg', 3), file('photos/two.jpg', 4)],
  })
  await screen.findByRole('table', { name: 'Files in this ZIP' })
  const date = new Date('2026-03-14T00:00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC' })
  expect(rows()).toEqual([
    ['photos', '7 B', ''],
    ['b9.txt', '5 B', date],
    ['b10.txt', '2 KB', date],
  ])
  // a tap on a file does nothing, so the view says why
  expect(screen.getByText(/You can look, but not open a file from here/)).toBeTruthy()
  expect((screen.getByRole('button', { name: 'Back to the folder above' }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'photos' }))
  expect(rows().map((r) => r[0])).toEqual(['sea', 'two.jpg'])
  const back = screen.getByRole('button', { name: 'Back to the folder above' })
  expect(document.activeElement).toBe(back)
  fireEvent.click(screen.getByRole('button', { name: 'sea' }))
  expect(rows().map((r) => r[0])).toEqual(['one.jpg'])
  expect(screen.getByText('photos › sea')).toBeTruthy()
  fireEvent.click(back)
  fireEvent.click(back)
  expect(rows()).toHaveLength(3)
})

it('shows why a ZIP could not be read', async () => {
  await open({ kind: 'binary', message: 'Talos could not read this ZIP.' })
  expect(await screen.findByText('Talos could not read this ZIP.')).toBeTruthy()
  expect(screen.queryByRole('table')).toBeNull()
})

it('drops hidden and malformed entries from the answer, and keeps entries only for a ZIP', () => {
  const entries = [
    file('ok.txt', 1),
    file('app/.env'),
    file('app\\.env'),
    file('NODE_MODULES/a'),
    file(`bad${String.fromCharCode(7)}name`),
    file(''),
    { path: 7 },
    null,
    { path: 'odd', dir: false, size: -4, modified: 'soon' },
  ]
  expect(answer({ entries }).entries).toEqual([file('ok.txt', 1), { path: 'odd', dir: false, size: 0, modified: null }])
  expect(answer({ kind: 'text', text: 'a', entries }).entries).toBeUndefined()
})
