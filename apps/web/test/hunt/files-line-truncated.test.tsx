import { screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { expect, it, vi } from 'vitest'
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

const mk = (read: FilesClient['read']) => {
  const files: FilesClient = {
    list: async (threadId, path) => ({ threadId, path, root: '/x', entries: [], more: 0 }) as never,
    read,
  }
  const c = setup()
  Object.defineProperty(c, 'files', { value: files, configurable: true })
  return c
}
const chunk = (
  path: string,
  offset: number,
  text: string,
  nextOffset: number | null,
  mtime = '2026-11-11T10:00:00.000Z',
) =>
  ({
    threadId: 'general',
    path,
    kind: 'text',
    size: 600,
    mtime,
    text,
    offset,
    nextOffset,
    truncated: false,
  }) satisfies FilesFile

it('a cited line reached by a later chunk is scrolled to', async () => {
  const scroll = vi.fn()
  Element.prototype.scrollIntoView = scroll
  const c = mk(async (_t, path, offset) => chunk(path, offset, `${offset}\n`.repeat(30), offset === 0 ? 300 : null))
  renderWith(<Pane2 />, c)
  expect(await screen.findByTestId('cited-line')).toBeTruthy()
  expect(scroll).toHaveBeenCalled()
})

it('a file that keeps changing stops the auto-load with a note, not silence', async () => {
  let reads = 0
  const c = mk(async (_t, path, offset) => {
    reads++
    await new Promise((r) => setTimeout(r, 2))
    return chunk(path, offset, 'x\n'.repeat(5), 300, `2026-11-11T10:00:${String(reads % 60).padStart(2, '0')}.000Z`)
  })
  renderWith(<Pane2 />, c)
  expect(await screen.findByText('Line 50 is past the part of this file shown here.')).toBeTruthy()
  expect(reads).toBeLessThanOrEqual(32) // 15 chunks, each of which may start over once
})

it('a line cut in the middle by a chunk boundary is not taken as loaded', async () => {
  const c = mk(async (_t, path, offset) =>
    offset === 0 ? chunk(path, 0, 'a\n'.repeat(49) + 'half', 300) : chunk(path, offset, ' line\nz\n', null),
  )
  const spy = vi.spyOn(c.files as never as FilesClient, 'read')
  renderWith(<Pane2 />, c)
  await waitFor(() => expect(screen.getByTestId('cited-line').textContent).toContain('half line'))
  expect(spy.mock.calls.length).toBe(2)
})

let again: () => void = () => {}
function Pane3() {
  const b = useFilesBrowser('general')
  const { view } = b
  again = () => void view('big.ts')
  useEffect(() => void view('big.ts'), [view])
  return <FilesPane b={b} layout="pane" line={50} />
}

it('opening the same file again starts the auto-load again, each opening needing most of the budget', async () => {
  // line 50 is in the 10th chunk of 5 lines: 9 auto-loads per opening, more than half of the 15-chunk budget,
  // so a second opening only reaches it if the count started again
  let version = 0
  const c = mk(async (_t, path, offset) => {
    await new Promise((r) => setTimeout(r, 1))
    return chunk(path, offset, `${offset}\n`.repeat(5), offset < 2700 ? offset + 300 : null, `v${version}`)
  })
  renderWith(<Pane3 />, c)
  await screen.findByTestId('cited-line')
  version = 1
  again()
  await waitFor(() => expect(screen.queryByTestId('cited-line')).toBeNull())
  expect(await screen.findByTestId('cited-line')).toBeTruthy()
  expect(screen.queryByText('Line 50 is past the part of this file shown here.')).toBeNull()
})

function PaneWindowed() {
  const b = useFilesBrowser('general')
  const { view } = b
  useEffect(() => void view('long.log'), [view])
  return <FilesPane b={b} layout="pane" line={1500} />
}

it('a long file (shown through a window) scrolls to a cited line that a later chunk brings in', async () => {
  // the first chunk is already 1000 lines or more, so the window is up before the cited line exists
  const c = mk(async (_t, path, offset) => chunk(path, offset, `${offset}\n`.repeat(1200), offset === 0 ? 300 : null))
  renderWith(<PaneWindowed />, c)
  const hit = await screen.findByTestId('cited-line')
  expect(hit.getAttribute('aria-current')).toBe('location')
  expect(Number.parseFloat(screen.getByTestId('code-scroll').scrollTop.toString())).toBeGreaterThan(1499 * 20 - 300)
})
