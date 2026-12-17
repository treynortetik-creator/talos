import { fireEvent, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import type { FilesClient, FilesFile } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

function Pane() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

/** `text(offset, read)` is the chunk of the read-th read; `size(read)` is the file size at that read. */
function open(text: (offset: number, read: number) => string, fileSize: (read: number) => number) {
  let size = 400
  let reads = 0
  const files: FilesClient = {
    list: async (threadId, path) =>
      ({ threadId, path, root: '/x', entries: [{ name: 'dev.log', kind: 'file', size }], more: 0 }) as never,
    read: async (threadId, path, offset) => {
      size = fileSize(++reads)
      return {
        threadId,
        path,
        kind: 'text',
        size,
        mtime: new Date(1_800_000_000_000 + size).toISOString(),
        text: text(offset, reads),
        offset,
        nextOffset: offset + 100 < size ? offset + 100 : null,
        truncated: false,
      } satisfies FilesFile
    },
  }
  const c = setup()
  Object.defineProperty(c, 'files', { value: files, configurable: true })
  renderWith(<Pane />, c)
}

const openLog = async () => {
  fireEvent.click(await screen.findByRole('treeitem', { name: 'dev.log' }))
  await screen.findByText(/chunk-at-0|v1-from-0/)
}

it('Show more on a log that is being appended to shows the next part, not the first part again', async () => {
  open(
    (o) => `chunk-at-${o}\n`,
    (n) => 400 + n * 10,
  )
  await openLog()
  fireEvent.click(await screen.findByRole('button', { name: 'Show more' }))
  await screen.findByText(/chunk-at-100/)
  expect(screen.getByText(/chunk-at-0/)).not.toBeNull()
})

it('a file rewritten to a larger size starts over instead of joining two versions', async () => {
  // the first read is version 1; every later read is version 2, larger, with other content
  open(
    (o, n) => `v${n === 1 ? 1 : 2}-from-${o}\n`,
    (n) => (n === 1 ? 400 : 500),
  )
  await openLog()
  fireEvent.click(await screen.findByRole('button', { name: 'Show more' }))
  await screen.findByText(/v2-from-0/)
  expect(screen.queryByText(/v1-from-0/)).toBeNull()
})
