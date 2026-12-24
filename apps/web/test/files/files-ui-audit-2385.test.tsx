// UI audit 2026-12-21 (#2385): a PDF opened from Thread files fills its box (TL08), the filter also looks in folders
// nobody opened (TL21), and the Library table has no From column, so its Sent time fits (TL30).

import type { FilesEntryT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

vi.mock('../../src/features/threads/pdfDocument.ts', () => ({
  AnnotationMode: { DISABLE: 0 },
  openPdf: () => ({
    destroy: async () => {},
    promise: Promise.resolve({
      numPages: 1,
      getPage: async () => ({
        getViewport: () => ({ width: 600, height: 800 }),
        render: () => ({ promise: Promise.resolve(), cancel() {} }),
      }),
    }),
  }),
}))

function Folder({ layout }: { layout: 'pane' | 'sheet' }) {
  return <FilesPane b={useFilesBrowser('general')} layout={layout} />
}

/** A client whose thread folder holds `listings` (by path). */
function folderOf(listings: Record<string, FilesEntryT[]>, root = '/project') {
  const client = setup()
  vi.spyOn(client.files!, 'list').mockImplementation(async (threadId, path) => ({
    threadId,
    path,
    root,
    more: 0,
    entries: listings[path] ?? [],
  }))
  return client
}

describe('TL08: a PDF preview', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 200 })),
    )
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly seen: (e: unknown[]) => void) {}
        observe(target: Element) {
          this.seen([{ isIntersecting: true, target }])
        }
        unobserve() {}
        disconnect() {}
      },
    )
  })
  afterEach(() => vi.unstubAllGlobals())
})

describe('TL21: the filter', () => {
  const filterBy = (value: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } })
  const tree = {
    '': [{ kind: 'dir', name: 'docs' }],
    docs: [{ kind: 'dir', name: 'old' }],
    'docs/old': [{ kind: 'file', name: 'budget.txt' }],
  } satisfies Record<string, FilesEntryT[]>
  const notAll = 'Not every folder was looked in. To look further, clear the filter and open more folders.'

  it('finds a file and a folder in folders nobody opened, and leaves the tree as it was when cleared', async () => {
    renderWith(<Folder layout="pane" />, folderOf(tree))
    await screen.findByRole('treeitem', { name: 'docs' })
    filterBy('budget')
    expect(screen.getByText('Looking in the folders…')).toBeTruthy()
    expect(await screen.findByRole('treeitem', { name: 'budget.txt' })).toBeTruthy()
    filterBy('old')
    expect(screen.getByRole('treeitem', { name: 'old' })).toBeTruthy()
    filterBy('nowhere')
    expect(await screen.findByText('Nothing listed here matches.')).toBeTruthy()
    await vi.waitFor(() => expect(screen.queryByText('Looking in the folders…')).toBeNull())
    expect(screen.queryByText(notAll)).toBeNull()
    filterBy('')
    expect(screen.getAllByRole('treeitem').map((r) => r.getAttribute('aria-label'))).toEqual(['docs'])
  })

  it('in the whole home folder opens nothing by itself, and says it did not look everywhere and what to do', async () => {
    const client = folderOf(tree, '/Users/alex')
    renderWith(<Folder layout="pane" />, client)
    await screen.findByRole('treeitem', { name: 'docs' })
    filterBy('budget')
    expect(screen.getByText(notAll)).toBeTruthy()
    await new Promise((r) => setTimeout(r, t(400))) // longer than the pause before a search
    expect(client.files!.list).toHaveBeenCalledTimes(1)
    // following those words finds the file
    filterBy('')
    fireEvent.click(screen.getByRole('treeitem', { name: 'docs' }))
    await screen.findByRole('treeitem', { name: 'old' })
    filterBy('budget')
    expect(screen.getByText(notAll)).toBeTruthy()
    filterBy('')
    fireEvent.click(screen.getByRole('treeitem', { name: 'old' }))
    await screen.findByRole('treeitem', { name: 'budget.txt' })
    filterBy('budget')
    expect(screen.getByRole('treeitem', { name: 'budget.txt' })).toBeTruthy()
    expect(screen.queryByText(notAll)).toBeNull()
  })

  it('does not send you to open folders when every one was looked in', async () => {
    renderWith(<Folder layout="pane" />, folderOf({ '': [{ kind: 'file', name: 'notes.txt' }] }))
    await screen.findByRole('treeitem', { name: 'notes.txt' })
    filterBy('budget')
    expect(await screen.findByText('Nothing listed here matches.')).toBeTruthy()
    expect(screen.queryByText(notAll)).toBeNull()
  })
})
