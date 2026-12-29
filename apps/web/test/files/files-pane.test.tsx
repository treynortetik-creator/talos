import type { FilesEntryT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import type { FilesClient, FilesFile } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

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

function Pane() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

const Sheet = () => <FilesPane b={useFilesBrowser('t1')} layout="sheet" />

function Pane2() {
  const b = useFilesBrowser('general')
  const { view } = b
  useEffect(() => void view('big.ts'), [view])
  return <FilesPane b={b} layout="pane" line={50} />
}

// Bug hunt (Fable, 2026-11-11), MEDIUM: the desktop Files pane kept thread A's open file after switching to thread B (the pane
// is the same component across threads), and "Show more" then appended B's same-named file to A's text. The browser's state
// (the open file, its paging, the tree, the filter) belongs to one thread; switching threads starts it over, and an answer
// for the thread left behind is never shown in the new one.
describe('files per thread', () => {
  afterEach(cleanup)

  /** A Mac whose every thread has a README.md in two chunks, each chunk saying which thread and offset it came from. */
  function fakeFiles(hold?: { gate: Promise<void> }): FilesClient {
    return {
      list: async (threadId, path) => {
        const entries = [{ name: 'README.md', kind: 'file' as const, size: 20 }]
        return { threadId, path, entries, root: '/project', more: 0 }
      },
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
  }
  function mount(files: FilesClient, threadId: string) {
    const c = setup()
    Object.defineProperty(c, 'files', { value: files, configurable: true })
    const seen: Seen = { b: null, go: () => {} }
    renderWith(<Host first={threadId} seen={seen} />, c)
    return { seen, switchTo: (t: string) => seen.go(t) }
  }
  const text = (b: B | null) => (b?.viewing?.state === 'ok' ? b.viewing.text : null)

  describe('the Files browser belongs to one thread', () => {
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
  })
})

// A .csv or .tsv opened under Files reads as a table (the same parser and table as a reply's attachment card), with the raw text
// one press away; a partly-read file says so and never shows a half-read record.
describe('files delimited', () => {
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
})

// Mention in chat: a tap (or m) on a file row puts its path in that thread's box, and says so.
describe('mention ui', () => {
  afterEach(() => {
    cleanup()
    useComposerStore.setState({ prefill: {} })
  })

  function mount() {
    return render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={setup({})}>
          <Composer threadId="t1" placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
  }

  describe('several mentions waiting for the chat', () => {
    it('keeps every tapped file, in order, and lands them after the draft', async () => {
      useComposerStore.getState().prefillComposer('t1', '@a.md', 'mention')
      useComposerStore.getState().prefillComposer('t1', '@b.md', 'mention')
      expect(useComposerStore.getState().prefill.t1).toEqual({ text: '@a.md @b.md', mode: 'mention' })
      mount()
      const box = (await screen.findByPlaceholderText('Message')) as HTMLTextAreaElement
      await waitFor(() => expect(box.value).toBe('@a.md @b.md '))
    })
  })

  describe('Mention in chat on a file row', () => {
    it("a file with a thread's name goes in as code, not as a link to that thread", async () => {
      const client = setup()
      const name = client.store.getState().threads.find((t) => !t.archived)?.name ?? ''
      vi.spyOn(client.files!, 'list').mockResolvedValue({
        threadId: 't1',
        root: '/p',
        more: 0,
        path: '',
        entries: [{ kind: 'file', name }],
      } as never)
      const read = vi.spyOn(client.files!, 'read')
      renderWith(<Sheet />, client)
      await screen.findByRole('treeitem', { name })
      fireEvent.click(screen.getByRole('button', { name: `Mention ${name} in chat` }))
      expect(useComposerStore.getState().prefill.t1?.text).toBe(`\`${name}\``)
      expect(read).not.toHaveBeenCalled() // the tap does not open the file as well
    })
  })
})

describe('files line truncated', () => {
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
})

describe('folder search', () => {
  const filterBy = (value: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } })
  const tree = {
    '': [{ kind: 'dir', name: 'docs' }],
    docs: [{ kind: 'dir', name: 'old' }],
    'docs/old': [{ kind: 'file', name: 'budget.txt' }],
  } satisfies Record<string, FilesEntryT[]>
  it('finds a file inside unopened folders', async () => {
    const client = setup()
    vi.spyOn(client.files!, 'list').mockImplementation(async (threadId, path) => ({
      threadId,
      path,
      root: '/project',
      more: 0,
      entries: tree[path as keyof typeof tree] ?? [],
    }))
    renderWith(<Pane />, client)
    await screen.findByRole('treeitem', { name: 'docs' })
    filterBy('budget')
    expect(await screen.findByRole('treeitem', { name: 'budget.txt' })).toBeTruthy()
  })
})
