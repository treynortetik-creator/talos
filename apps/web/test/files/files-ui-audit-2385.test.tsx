// UI audit 2026-12-21 (#2385): a PDF opened from Thread files fills its box (TL08), a filter with no match says it only looked
// in the folders that were opened (TL21), and the Library table has no From column, so its Sent time fits (TL30).

import type { FilesEntryT } from '@talos-app/protocol'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { SentFiles } from '../../src/features/files/SentFiles.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { setFakePages } from '../../src/features/pages/pagesData.ts'
import { ClientProvider } from '../../src/lib/client.ts'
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
function folderOf(listings: Record<string, FilesEntryT[]>) {
  const client = setup()
  vi.spyOn(client.files!, 'list').mockImplementation(async (threadId, path) => ({
    threadId,
    path,
    root: '/project',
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

  it.each(['pane', 'sheet'] as const)('opened from Files (%s) fills the width of its box', async (layout) => {
    renderWith(<Folder layout={layout} />, setup())
    fireEvent.click(await screen.findByRole('treeitem', { name: 'reports' }))
    fireEvent.click(await screen.findByRole('treeitem', { name: 'q3.pdf' }))
    const page = await screen.findByRole('img', { name: 'q3.pdf, page 1' })
    expect(page.classList.contains('w-full')).toBe(true)
    expect(page.className).not.toContain('max-h-')
  })
})

describe('TL21: a filter that matches nothing', () => {
  const filterBy = (value: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } })

  it('says it only looked in the opened folders, at any depth, and what to do', async () => {
    const client = folderOf({
      '': [{ kind: 'dir', name: 'docs' }],
      docs: [{ kind: 'dir', name: 'old' }],
      'docs/old': [{ kind: 'file', name: 'budget.txt' }],
    })
    renderWith(<Folder layout="pane" />, client)
    await screen.findByRole('treeitem', { name: 'docs' })
    const words =
      'No match. Only looked in the folders you opened. To look further, clear the filter and open more folders.'
    filterBy('budget')
    expect(screen.getByText(words)).toBeTruthy()
    // following those words finds the file
    filterBy('')
    fireEvent.click(screen.getByRole('treeitem', { name: 'docs' }))
    await screen.findByRole('treeitem', { name: 'old' })
    filterBy('budget')
    expect(screen.getByText(words)).toBeTruthy()
    filterBy('')
    fireEvent.click(screen.getByRole('treeitem', { name: 'old' }))
    await screen.findByRole('treeitem', { name: 'budget.txt' })
    filterBy('budget')
    expect(screen.getByRole('treeitem', { name: 'budget.txt' })).toBeTruthy()
  })
})

it('TL30: the Library table has no From column, and every row still lines up with its headings', async () => {
  vi.stubEnv('VITE_FAKE', '1') // the pages come from setFakePages
  onTestFinished(() => {
    setFakePages([])
    vi.unstubAllEnvs()
  })
  const at = new Date().toISOString()
  setFakePages([
    {
      id: `pg_${'a'.repeat(32)}`,
      title: 'Plan',
      thread_id: 'general',
      created_at: at,
      updated_at: at,
      current: 'a'.repeat(64),
      versions: [],
      share: null,
    },
  ])
  const { container } = render(
    <ClientProvider client={setup()}>
      <MemoryRouter>
        <SentFiles layout="table" />
      </MemoryRouter>
    </ClientProvider>,
  )
  const table = await screen.findByRole('table')
  await vi.waitFor(() => {
    expect(container.querySelector('tr[data-kind="page"]')).toBeTruthy()
    expect(container.querySelector('tr[data-kind="file"]')).toBeTruthy()
  })
  const heads = within(table).getAllByRole('columnheader')
  expect(heads.map((h) => h.textContent)).toEqual(['Type', 'Name', 'Thread', 'Size', 'Sent'])
  for (const row of container.querySelectorAll('tbody tr')) {
    expect(row.children).toHaveLength(5)
    // a long name gives way (it is cut with …), so it never pushes the time past the edge
    expect([...(row.children[1]?.classList ?? [])]).toEqual(expect.arrayContaining(['w-full', 'max-w-0']))
    expect(row.lastElementChild?.textContent).toMatch(/\d:\d\d/) // the time sits under Sent
  }
  // at the largest text size (a pane under 24em) the time takes two lines instead of squeezing the name to nothing
  expect(table.parentElement?.classList.contains('@container')).toBe(true)
  for (const row of container.querySelectorAll('tbody tr'))
    expect(row.lastElementChild?.classList.contains('@max-[24em]:whitespace-normal')).toBe(true)
  // who sent the files is said by the switch above the table
  expect(screen.getByRole('radio', { name: /^From /, checked: true })).toBeTruthy()
})
