// Bug hunt (Fable, 2026-11-11), MEDIUM: the desktop Files pane kept thread A's open file after switching to thread B (the pane
// is the same component across threads), and "Show more" then appended B's same-named file to A's text. The browser's state
// (the open file, its paging, the tree, the filter) belongs to one thread; switching threads starts it over, and an answer
// for the thread left behind is never shown in the new one.
import { act, cleanup, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import type { FilesClient, FilesFile, FilesListing } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)

/** A Mac whose every thread has a README.md in two chunks, each chunk saying which thread and offset it came from. */
function fakeFiles(hold?: { gate: Promise<void> }) {
  const files: FilesClient = {
    list: async (threadId, path) =>
      ({
        threadId,
        path,
        entries: [{ name: 'README.md', kind: 'file', size: 20 }],
        truncated: false,
      }) as unknown as FilesListing,
    read: async (threadId, path, offset) => {
      if (hold && threadId === 'a') await hold.gate
      return {
        threadId,
        path,
        kind: 'text',
        size: 20,
        mtime: '2026-11-11T10:00:00.000Z',
        text: `[${threadId}@${offset}]`,
        offset,
        nextOffset: offset === 0 ? 10 : null,
        truncated: false,
      } satisfies FilesFile
    },
  }
  return files
}

type B = ReturnType<typeof useFilesBrowser>
type Seen = { b: B | null; go: (t: string) => void }
function Probe({ t, seen }: { t: string; seen: Seen }) {
  seen.b = useFilesBrowser(t)
  return null
}
// the thread switches inside the provider (a rerender from outside would leave it), as the pane sees it
function Host({ first, seen }: { first: string; seen: Seen }) {
  const [t, setT] = useState(first)
  seen.go = setT
  return <Probe t={t} seen={seen} />
}
function mount(files: FilesClient, threadId: string) {
  const c = setup()
  Object.defineProperty(c, 'files', { value: files, configurable: true })
  const seen: Seen = { b: null, go: () => {} }
  renderWith(<Host first={threadId} seen={seen} />, c)
  const switchTo = (t: string) => seen.go(t)
  return { seen, switchTo }
}
const text = (b: B | null) => (b?.viewing?.state === 'ok' ? b.viewing.text : null)

describe('the Files browser belongs to one thread', () => {
  it("switching threads closes the open file: B never shows A's text, and Show more never joins them", async () => {
    const { seen, switchTo } = mount(fakeFiles(), 'a')
    await act(() => seen.b?.view('README.md'))
    expect(text(seen.b)).toBe('[a@0]')
    act(() => switchTo('b'))
    await waitFor(() => expect(seen.b?.viewing).toBeNull())
    await act(() => seen.b?.more()) // nothing open: nothing to page
    expect(text(seen.b)).toBeNull()
    await act(() => seen.b?.view('README.md'))
    expect(text(seen.b)).toBe('[b@0]')
    await act(() => seen.b?.more())
    expect(text(seen.b)).toBe('[b@0][b@10]') // B's own chunks only
  })

  it('an answer for the thread left behind is never shown in the new one', async () => {
    let release = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const { seen, switchTo } = mount(fakeFiles({ gate }), 'a')
    let pending: Promise<void> | undefined
    act(() => {
      pending = seen.b?.view('README.md') // A's read is held
    })
    act(() => switchTo('b'))
    release()
    await act(async () => {
      await pending
    })
    expect(text(seen.b)).toBeNull()
  })

  it('the filter and the opened folders start over too', async () => {
    const { seen, switchTo } = mount(fakeFiles(), 'a')
    act(() => seen.b?.setFilter('read'))
    act(() => seen.b?.toggle('docs'))
    act(() => switchTo('b'))
    await waitFor(() => expect(seen.b?.filter).toBe(''))
    expect(seen.b?.open.size).toBe(0)
  })

  it('keeps the readable prefix when loading the next chunk fails', async () => {
    const files = fakeFiles()
    const original = files.read
    files.read = async (...args) => {
      if (args[2] > 0) throw new Error('The Mac disconnected.')
      return original(...args)
    }
    const { seen } = mount(files, 'general')
    await act(() => seen.b?.view('README.md'))
    expect(text(seen.b)).toBe('[general@0]')
    await act(() => seen.b?.more())
    expect(text(seen.b)).toBe('[general@0]')
  })

  it('keeps the refreshed folder when the initial listing finishes last', async () => {
    const files = fakeFiles()
    const initial = Promise.withResolvers<FilesListing>()
    const listing = (names: string[]): FilesListing => ({
      threadId: 'general',
      path: '',
      root: '/project',
      more: 0,
      entries: names.map((name) => ({ kind: 'file', name, size: 3 })),
    })
    let requests = 0
    files.list = async () => (++requests === 1 ? initial.promise : listing(['notes.txt']))
    const { seen } = mount(files, 'general')
    expect(requests).toBe(1)
    await act(async () => seen.b?.reload(''))
    expect(seen.b?.rows.map((row) => row.name)).toEqual(['notes.txt'])
    await act(async () => initial.resolve(listing([])))
    expect(seen.b?.rows.map((row) => row.name)).toEqual(['notes.txt'])
  })

  it('keeps the most recent preview when the same file is reopened', async () => {
    const files = fakeFiles()
    const original = files.read
    const held = Promise.withResolvers<void>()
    let reads = 0
    files.read = async (...args) => {
      const first = ++reads === 1
      const result = await original(...args)
      if (first) await held.promise
      return { ...result, text: first ? 'first version' : 'revised version' }
    }
    const { seen } = mount(files, 'general')
    let pending: Promise<void> | undefined
    act(() => {
      pending = seen.b?.view('README.md')
    })
    act(() => seen.b?.clearView())
    await act(() => seen.b?.view('README.md'))
    expect(text(seen.b)).toBe('revised version')
    await act(async () => {
      held.resolve()
      await pending
    })
    expect(text(seen.b)).toBe('revised version')
  })

  it('Show more does not combine different versions of the file', async () => {
    const files = fakeFiles()
    files.read = async (threadId, path, offset) => ({
      threadId,
      path,
      offset,
      kind: 'text',
      size: 4,
      truncated: false,
      text: offset === 0 ? 'AA' : 'BB',
      nextOffset: offset === 0 ? 2 : null,
      mtime: offset === 0 ? '2026-01-01T00:00:00Z' : '2026-01-01T00:01:00Z',
    })
    const { seen } = mount(files, 'a')
    await act(() => seen.b?.view('README.md'))
    expect(text(seen.b)).toBe('AA')
    await act(() => seen.b?.more())
    expect(text(seen.b)).not.toBe('AABB')
  })

  it('opens a top-level folder named constructor', async () => {
    const files = fakeFiles()
    files.list = async (threadId, path) => ({
      threadId,
      path,
      root: '/project',
      more: 0,
      entries: path ? [{ name: 'notes.txt', kind: 'file' }] : [{ name: 'constructor', kind: 'dir' }],
    })
    const { seen } = mount(files, 'general')
    await waitFor(() => expect(seen.b?.rows.map((r) => r.path)).toEqual(['constructor']))
    await act(async () => seen.b?.toggle('constructor'))
    expect(seen.b?.rows.map((r) => r.path)).toContain('constructor/notes.txt')
  })
})
