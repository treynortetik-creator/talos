import { RELAY_STORAGE_LOW, threadMentions } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { CodeView } from '../../src/features/files/CodeView.tsx'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { UPLOAD_TEXT } from '../../src/features/files/FilesUpload.tsx'
import { addMention, mentionText } from '../../src/features/files/mention.ts'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { treeRows, useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { closePane, openPane, paneLayout, resetPanesForTests } from '../../src/features/panes/panesStore.ts'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { HttpError } from '../../src/lib/http.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import type { FilesClient, FilesFile, FilesListing } from '../../src/lib/v2Client.ts'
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

function Folder() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

function FolderFilesTree() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

function Pane() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

const Sheet = () => <FilesPane b={useFilesBrowser('t1')} layout="sheet" />

function PaneFilesGrowing() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

function Pane2() {
  const b = useFilesBrowser('general')
  const { view } = b
  useEffect(() => void view('big.ts'), [view])
  return <FilesPane b={b} layout="pane" line={50} />
}

describe('code view window', () => {
  afterEach(cleanup)

  const big = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n')

  describe('CodeView with a large file', () => {
    it('Wrap wraps the lines of a file, and their numbers stay', () => {
      render(<CodeView text={big(3)} />)
      const wrap = screen.getByRole('button', { name: 'Wrap' })
      fireEvent.click(wrap)
      expect(wrap.getAttribute('aria-pressed')).toBe('true')
      expect(screen.getAllByTestId('line-no').map((n) => n.textContent)).toEqual(['1', '2', '3'])
    })

    it('shows the lines at the place the owner scrolled to', () => {
      render(<CodeView text={big(50_000)} />)
      const box = screen.getByTestId('code-scroll')
      box.scrollTop = 20 * 30_000
      fireEvent.scroll(box)
      expect(screen.getAllByTestId('line-no').map((n) => n.textContent)).toContain('30001')
    })

    it('puts a cited line deep in a big file on screen', () => {
      render(<CodeView text={big(50_000)} line={40_000} />)
      expect(screen.getByTestId('cited-line').textContent).toContain('line 40000')
    })
  })
})

// Bug hunt (Fable, 2026-11-11), MEDIUM: the desktop Files pane kept thread A's open file after switching to thread B (the pane
// is the same component across threads), and "Show more" then appended B's same-named file to A's text. The browser's state
// (the open file, its paging, the tree, the filter) belongs to one thread; switching threads starts it over, and an answer
// for the thread left behind is never shown in the new one.
describe('files per thread', () => {
  afterEach(cleanup)

  it('the panes open in a thread are still open after a reload, and a closed one stays closed', () => {
    openPane('a', 'library')
    openPane('a', 'terminal')
    openPane('b', 'terminal')
    closePane('b', 'terminal')
    resetPanesForTests()
    expect(paneLayout('a').open).toEqual(['library', 'terminal'])
    expect(paneLayout('b').open).toEqual([])
    localStorage.clear()
    resetPanesForTests()
  })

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

    it('Show more that fails keeps the text that was read', async () => {
      const files = fakeFiles()
      const read = files.read
      files.read = async (...a) => (a[2] > 0 ? Promise.reject(new Error('gone')) : read(...a))
      const { seen } = mount(files, 'a')
      await act(() => seen.b?.view('README.md'))
      await act(() => seen.b?.more())
      expect(text(seen.b)).toBe('[a@0]')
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

describe('files refresh on return', () => {
  it('lists the folder again when the tab comes back, keeping the filter', async () => {
    const client = setup()
    const base = { threadId: 'general', root: '/project', more: 0, path: '' }
    const list = vi
      .spyOn(client.files!, 'list')
      .mockResolvedValueOnce({ ...base, entries: [{ kind: 'file', name: 'ملاحظات-🌙.txt' }] })
      .mockResolvedValue({
        ...base,
        entries: [
          { kind: 'file', name: 'ملاحظات-🌙.txt' },
          { kind: 'file', name: 'نسخة-🌙.txt' },
        ],
      })
    renderWith(<Folder />, client)
    await screen.findByRole('treeitem', { name: 'ملاحظات-🌙.txt' })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '🌙' } })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(await screen.findByRole('treeitem', { name: 'نسخة-🌙.txt' })).toBeTruthy()
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('🌙')
    expect(list).toHaveBeenCalledTimes(2)
  })
})

describe('files tree', () => {
  it('a closed folder keeps its files to itself; the filter finds them in any case of letters', () => {
    const ok = (entries: object[]) => ({ state: 'ok', listing: { entries, more: 0 } }) as never
    const dirs = { '': ok([{ name: 'docs', kind: 'dir' }]), docs: ok([{ name: 'Notes.txt', kind: 'file' }]) }
    const paths = (open: string[], filter: string) => treeRows(dirs, new Set(open), filter).map((r) => r.path)
    expect(paths([], '')).toEqual(['docs'])
    expect(paths(['docs'], '')).toEqual(['docs', 'docs/Notes.txt'])
    expect(paths([], 'NOTES')).toEqual(['docs', 'docs/Notes.txt'])
  })

  it('switches a workspace Markdown file between rendered and source, keeping the fetched characters across Show more', async () => {
    const client = setup()
    const files = client.files!
    const base = { threadId: 'general', root: '/project', more: 0 }
    vi.spyOn(files, 'list').mockResolvedValue({ ...base, path: '', entries: [{ kind: 'file', name: 'notes.md' }] })
    const first = '---\ntitle: Notes\n---\n\n# Heading\n\n```js\nlet a = 1\n'
    const second = '\nmore after the fence\n'
    vi.spyOn(files, 'read')
      .mockResolvedValueOnce({
        kind: 'text',
        size: 99,
        text: first,
        truncated: true,
        nextOffset: first.length,
      } as never)
      .mockResolvedValueOnce({ kind: 'text', size: 99, text: second, truncated: false, nextOffset: null } as never)
    renderWith(<FolderFilesTree />, client)
    fireEvent.click(await screen.findByRole('treeitem', { name: 'notes.md' }))
    const viewer = await screen.findByTestId('files-viewer')
    await screen.findByRole('button', { name: 'Source' })
    expect(screen.getByRole('button', { name: 'Rendered' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Source' }))
    expect(viewer.textContent).toContain('title: Notes')
    expect(viewer.textContent).toContain('```js')
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
    await vi.waitFor(() => expect(viewer.textContent).toContain('more after the fence'))
    expect(screen.getByRole('button', { name: 'Source' }).getAttribute('aria-pressed')).toBe('true')
    expect(viewer.textContent).toContain('```js')
    fireEvent.click(screen.getByRole('button', { name: 'Rendered' }))
    expect(viewer.textContent).not.toContain('```js')
  })

  it('says an opened folder is empty, and retries a failed folder in place without closing it', async () => {
    const client = setup()
    const files = client.files!
    const base = { threadId: 'general', root: '/project', more: 0 }
    const list = vi
      .spyOn(files, 'list')
      .mockResolvedValueOnce({
        ...base,
        path: '',
        entries: [
          { kind: 'dir', name: 'blank' },
          { kind: 'dir', name: 'broken' },
        ],
      })
      .mockResolvedValueOnce({ ...base, path: 'blank', entries: [] })
      .mockRejectedValueOnce(new Error('Listing failed'))
      .mockResolvedValueOnce({ ...base, path: 'broken', entries: [{ kind: 'file', name: 'a.txt' }] })
    renderWith(<FolderFilesTree />, client)
    fireEvent.click(await screen.findByRole('treeitem', { name: 'blank' }))
    expect((await screen.findByRole('status')).textContent).toBe('This folder is empty.')
    const broken = screen.getByRole('treeitem', { name: 'broken' })
    fireEvent.click(broken)
    await screen.findByText('Listing failed')
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('treeitem', { name: 'a.txt' })).toBeTruthy()
    expect(broken.getAttribute('aria-expanded')).toBe('true')
    expect(list).toHaveBeenCalledTimes(4)
    expect(list).toHaveBeenLastCalledWith('general', 'broken')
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
})

describe('folder image', () => {
  beforeEach(() => {
    // the relay no longer holds the file: the probe a load error makes answers 410, which is what makes the app ask the Mac
    vi.stubGlobal('fetch', async () => new Response(null, { status: 410 }))
  })
  afterEach(() => vi.unstubAllGlobals())

  /** Lets the relay probe a load error makes finish. */
  const settle = () =>
    act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve()
    })

  it('can retry an interrupted image GET while the Mac has not answered', async () => {
    renderWith(<ThreadFilesScreen />, setup(), '/files?t=general')
    fireEvent.click(await screen.findByRole('treeitem', { name: 'assets' }))
    fireEvent.click(await screen.findByRole('treeitem', { name: 'logo.png' }))
    const img = await screen.findByRole('img', { name: 'logo.png' })
    const original = img.getAttribute('src')
    fireEvent.error(img)
    await settle()
    const retry = screen.queryByRole('button', { name: /retry/i })
    expect(retry).toBeTruthy()
    fireEvent.click(retry!)
    expect(screen.getByAltText('logo.png').getAttribute('src')).not.toBe(original)
  })
})

describe('folder upload', () => {
  it('explains an empty file and continues uploading the other files', async () => {
    const client = setup()
    const upload = client.uploadMedia.bind(client)
    const send = vi.spyOn(client, 'uploadMedia').mockImplementation((file, meta) => {
      if (!file.size) return Promise.reject(new Error('HTTP 400'))
      return upload(file, meta)
    })
    renderWith(<ThreadFilesScreen />, client, '/files?t=general')
    const files = [new File([], 'empty.txt'), new File(['a'], 'control.txt')]
    fireEvent.change(await screen.findByTestId('files-upload-input'), { target: { files } })
    await waitFor(() => expect(screen.getByTestId('files-upload-line').textContent).toMatch(/empty.txt.*is empty/i))
    expect(send.mock.calls.map(([file]) => file.size)).toEqual([1])
    expect(await screen.findByRole('treeitem', { name: 'control.txt' })).toBeTruthy()
  })

  it.each<[string, unknown, string]>([
    ['the relay has no room (507)', new HttpError(507, undefined, RELAY_STORAGE_LOW), RELAY_STORAGE_LOW.message],
    ['the daily limit', new HttpError(429, undefined, { error: 'daily_limit' }), 'daily upload limit reached'],
    ['the hourly limit', new HttpError(429, undefined, { error: 'rate_limited' }), 'hourly upload limit reached'],
    ['too large', new HttpError(413), 'Too big to send'],
    ['a refused type', new HttpError(415), "this file type isn't supported"],
    ['signed out', new HttpError(401, undefined, { error: 'unauthorized' }), 'you were signed out'],
    ['a server error with no reason', new HttpError(502), 'the server had a problem'],
    [
      'the client itself',
      new TalosClientError('too_large', 'Too big to send (max 50 MB).'),
      'Too big to send (max 50 MB).',
    ],
    ['no answer at all', new TypeError('Failed to fetch'), UPLOAD_TEXT.relay],
  ])('a file that did not go up says why: %s', async (_what, error, words) => {
    const client = setup()
    vi.spyOn(client, 'uploadMedia').mockRejectedValue(error)
    renderWith(<ThreadFilesScreen />, client, '/files?t=general')
    fireEvent.change(await screen.findByTestId('files-upload-input'), { target: { files: [new File(['a'], 'a.txt')] } })
    await waitFor(() => expect(screen.getByTestId('files-upload-line').textContent).toContain(words))
    const line = screen.getByTestId('files-upload-line').textContent
    expect(line).toMatch(/^a\.txt: /)
    if (words !== UPLOAD_TEXT.relay) expect(line).not.toContain(UPLOAD_TEXT.relay)
  })
})

// The relay refuses an upload into a thread's folder: the line gives the relay's reason, not "didn't reach Talos" (#2335).
// The app's own upload code (socket-upload.ts) reads the answer.
describe('upload refusal reason', () => {
  async function lineAfter(fetchImpl: () => Promise<Response>, names = ['a.txt']): Promise<string> {
    const client = setup()
    const real = createSocketClient({ storage: createMemoryStorage(), fetchImpl: fetchImpl as typeof fetch })
    client.uploadMedia = (f, m) => real.uploadMedia(f, m)
    renderWith(<ThreadFilesScreen />, client, '/files?t=general')
    const files = names.map((n) => new File(['x'], n))
    fireEvent.change(await screen.findByTestId('files-upload-input'), { target: { files } })
    const line = await screen.findByRole('alert')
    await waitFor(() => expect(line.textContent).not.toMatch(/Uploading/))
    return line.textContent ?? ''
  }
  const refuse = (error: string, status: number) => async () => Response.json({ error }, { status })

  it.each([
    ['daily_limit', 429, "a.txt: Couldn't upload: daily upload limit reached"],
    ['rate_limited', 429, "a.txt: Couldn't upload: hourly upload limit reached, try again in a while"],
    ['file_type_not_allowed', 415, "a.txt: Couldn't upload: this file type isn't supported"],
    ['too_large', 413, 'a.txt: Too big to send (max 50 MB)'],
  ])('names the reason for %s', async (error, status, want) => {
    expect(await lineAfter(refuse(error, status))).toBe(want)
  })
})

// Mentioning a file from the thread folder in a message: the words that go in, how they join the draft, and and how several taps pile up.
describe('mention pure', () => {
  describe('mentionText', () => {
    it('quotes a path with a space, or the agent reads half of it', () => {
      expect(mentionText('my notes/plan 1.md')).toBe('@"my notes/plan 1.md"')
    })

    it('never links a thread that has the name of the file, which the agent may have made', () => {
      const threads = [{ id: 'garden', name: 'Garden' }]
      const nl = String.fromCharCode(10)
      for (const path of ['Garden', 'Garden,x', 'a @Garden x.md', `Garden "x" it's`, 'Garden`', `x${nl}@Garden`]) {
        const text = mentionText(path, threads)
        expect(threadMentions(addMention('look at', text), threads), text).toEqual([])
        expect(text.replaceAll('@ ', '@')).toContain(path)
      }
      expect(mentionText('Garden', threads)).toBe('`Garden`')
      expect(mentionText('Garden/plan.md', threads)).toBe('@Garden/plan.md')
      expect(mentionText('Garden.md', threads)).toBe('@Garden.md')
    })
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

describe('files growing log', () => {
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
    renderWith(<PaneFilesGrowing />, c)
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
})

describe('files line truncated', () => {
  it('a cited line in the part of a long file that is not shown is not called past its end', async () => {
    const read = { kind: 'text', size: 3e6, mtime: 'x', text: 'a\n'.repeat(10), nextOffset: null, truncated: true }
    const c = setup()
    const files = { list: async () => ({ path: '', root: '/x', entries: [], more: 0 }), read: async () => read }
    Object.defineProperty(c, 'files', { value: files, configurable: true })
    renderWith(<Pane2 />, c)
    expect(await screen.findByText('Line 50 is past the part of this file shown here.')).toBeTruthy()
    expect(screen.queryByText(/is past the end of this file/)).toBeNull()
  })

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
