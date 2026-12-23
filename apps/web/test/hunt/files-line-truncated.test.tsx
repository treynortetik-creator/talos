import { screen } from '@testing-library/react'
import { useEffect } from 'react'
import { expect, it } from 'vitest'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import type { FilesClient, FilesFile } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

function Pane() {
  const b = useFilesBrowser('general')
  const { view } = b
  useEffect(() => void view('big.log'), [view])
  return <FilesPane b={b} layout="pane" line={50} />
}

it('a cited line past the 2 MB cut of a longer file is not called "past the end of this file"', async () => {
  const files: FilesClient = {
    list: async (threadId, path) => ({ threadId, path, root: '/x', entries: [], more: 0 }) as never,
    // the Mac showed the first 2 MB of a 3 MB file: the rest is cut (truncated), not missing
    read: async (threadId, path, offset) =>
      ({
        threadId,
        path,
        kind: 'text',
        size: 3_000_000,
        mtime: '2026-11-11T10:00:00.000Z',
        text: 'line\n'.repeat(10),
        offset,
        nextOffset: null,
        truncated: true,
      }) satisfies FilesFile,
  }
  const c = setup()
  Object.defineProperty(c, 'files', { value: files, configurable: true })
  renderWith(<Pane />, c)
  await screen.findByText('The rest of this file is not shown: it is longer than the pane shows.')
  expect(screen.queryByText(/is past the end of this file/)).toBeNull()
  expect(screen.getByText('Line 50 is past the part of this file shown here.')).toBeTruthy()
})

function Pane2() {
  const b = useFilesBrowser('general')
  const { view } = b
  useEffect(() => void view('big.ts'), [view])
  return <FilesPane b={b} layout="pane" line={50} />
}

it('a cited line in a later chunk of the file is reached (marked), not left unloaded with no word', async () => {
  const files: FilesClient = {
    list: async (threadId, path) => ({ threadId, path, root: '/x', entries: [], more: 0 }) as never,
    read: async (threadId, path, offset) =>
      ({
        threadId,
        path,
        kind: 'text',
        size: 600,
        mtime: '2026-11-11T10:00:00.000Z',
        text: `${offset}\n`.repeat(30),
        offset,
        nextOffset: offset === 0 ? 300 : null,
        truncated: false,
      }) satisfies FilesFile,
  }
  const c = setup()
  Object.defineProperty(c, 'files', { value: files, configurable: true })
  renderWith(<Pane2 />, c)
  await screen.findAllByTestId('line-no')
  expect(await screen.findByTestId('cited-line')).toBeTruthy()
})
