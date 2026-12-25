import { type AttachmentRefT, type LibraryPinT, newId, RELAY_STORAGE_LOW, type SentFileT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { createMemoryRouter, MemoryRouter, RouterProvider, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mergeLibrary } from '../../src/features/files/libraryLogic.ts'
import { PIN_TEXT } from '../../src/features/files/pins.tsx'
import { SentFiles } from '../../src/features/files/SentFiles.tsx'
import { NO_FILTERS, type SentFilterState } from '../../src/features/files/sentLogic.ts'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { useOpenSent } from '../../src/features/files/useOpenSent.ts'
import { AUTO_PAGES, useSentFiles } from '../../src/features/files/useSentFiles.ts'
import { resetLimits } from '../../src/features/health/limits.ts'
import { PageCard } from '../../src/features/pages/PageCard.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { MarkdownFileCard } from '../../src/features/threads/MarkdownFileCard.tsx'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import type { FilesSentPage } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

const H = (c: string) => c.repeat(64)

function Where() {
  const l = useLocation()
  return <p data-testid="where">{l.pathname + l.search}</p>
}

function Back() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate(-1)}>
      Browser Back
    </button>
  )
}

describe('the one list of files and pages', () => {
  const NOW = Date.parse('2026-03-11T12:00:00Z')
  const at = (h: number) => new Date(NOW - h * 3_600_000).toISOString()
  const file = (name: string, h: number, kind = 'file') =>
    ({ message_id: `m_${name}`, created_at: at(h), index: 0, file: { name, kind, mime: '', size: 7 } }) as never
  const page = (title: string, h: number, thread_id = 'general') =>
    ({ id: title, title, thread_id, updated_at: at(h) }) as never
  const names = (over: Partial<SentFilterState>) =>
    mergeLibrary(
      [file('notes.txt', 1), file('report.html', 4, 'html')],
      [page('Plan', 3), page('Trip plan', 5, 'trip'), page('Old plan', 24 * 9)],
      { ...NO_FILTERS, ...over },
      false,
      NOW,
    ).map((r) => (r.kind === 'page' ? r.page.title : r.f.file.name))

  it('is newest first, and Files leaves the reports out', () => {
    expect(names({})).toEqual(['notes.txt', 'Plan', 'report.html', 'Trip plan', 'Old plan'])
    expect(names({ kind: 'files' })).toEqual(['notes.txt'])
  })

  it('filters the pages by name, thread and date too', () => {
    expect(names({ name: 'trip' })).toEqual(['Trip plan'])
    expect(names({ threadId: 'trip' })).not.toContain('Plan')
    expect(names({ range: 'week' })).not.toContain('Old plan')
  })
})

// Pin in Library (#1819): a Pin in Library button on a page or file card in the chat (next to Expand and Open in new tab), a
// Pinned section at the top of the Library (Unpin, then Pin again), and the list kept in config.json (`library_pins`) so every
// device sees it. Real components and the fake client's real config.patch path; fetch is stubbed.
describe('library pins', () => {
  // a media id: `md_` + 26 ULID characters, made from a short name
  const mid = (n: string) => `md_${n.replace(/\W/g, '').toUpperCase().padStart(26, '0').slice(-26)}`
  const PAGE_ID = 'pg_01JBF3V7Q8K2M4N6P8R0S2T4AB'
  const att = (): AttachmentRefT => ({
    media_id: newId('md'),
    kind: 'file',
    role: 'attachment',
    mime: 'text/markdown',
    name: 'plan.md',
    size: 100,
    sha256: 'a'.repeat(64),
  })
  const pinOf = (over: Partial<LibraryPinT> = {}): LibraryPinT => ({
    id: 'md_01JBF3V7Q8K2M4N6P8R0S2T4AA',
    kind: 'file',
    title: 'Budget.pdf',
    path: '/media/md_01JBF3V7Q8K2M4N6P8R0S2T4AA',
    pinned_at: '2026-12-16T10:00:00.000Z',
    ...over,
  })
  const info = {
    id: PAGE_ID,
    title: 'Trip budget (final)',
    thread_id: 'trip',
    created_at: '2026-11-10T09:00:00.000Z',
    updated_at: '2026-11-11T09:00:00.000Z',
    current: H('c'),
    versions: [{ hash: H('c'), bytes: 4096, at: '2026-11-11T09:00:00.000Z' }],
    share: null,
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', async (u: string, init?: RequestInit) =>
      String(u).startsWith('/api/pages') && init?.method !== 'HEAD'
        ? Response.json(info)
        : init?.method === 'HEAD'
          ? new Response(null, { status: 200 })
          : new Response('# Plan', { status: 200 }),
    )
    vi.stubGlobal('requestAnimationFrame', (f: () => void) => setTimeout(f, 0))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const pinsOf = (c: ReturnType<typeof setup>) => c.store.getState().config?.library_pins ?? []

  describe('the Pin in Library button on a chat card', () => {
    it('a page card: Pin in Library saves the pin in the shared config, and the button turns to Unpin', async () => {
      const client = setup()
      const patch = vi.spyOn(client, 'patchConfig')
      render(
        <ClientProvider client={client}>
          <MemoryRouter>
            <PageCard pageRef={{ page_id: PAGE_ID, title: 'x', version: H('c') }} threadId="trip" nowMs={0} />
          </MemoryRouter>
        </ClientProvider>,
      )
      const pin = await screen.findByRole('button', { name: PIN_TEXT.pinLabel('Trip budget (final)') })
      expect(pin.textContent).toContain(PIN_TEXT.pin)
      fireEvent.click(pin)
      await waitFor(() => expect(patch).toHaveBeenCalledTimes(1))
      const sent = ((patch.mock.calls[0]?.[0] ?? {}) as { library_pins?: LibraryPinT[] }).library_pins ?? []
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ id: PAGE_ID, kind: 'page', title: 'Trip budget (final)', path: `/p/${PAGE_ID}` })
      expect(Date.parse(sent[0]?.pinned_at ?? '')).toBeGreaterThan(0)
      await waitFor(() => expect(pinsOf(client).map((p) => p.id)).toEqual([PAGE_ID]))
      const un = await screen.findByRole('button', { name: PIN_TEXT.unpinLabel('Trip budget (final)') })
      fireEvent.click(un)
      await waitFor(() => expect(pinsOf(client)).toEqual([]))
      await screen.findByRole('button', { name: PIN_TEXT.pinLabel('Trip budget (final)') })
    })
  })

  describe('the Pinned section of the Library', () => {
    function library(pins: LibraryPinT[]) {
      const client = setup()
      client.store.setState((s) => (s.config ? { ...s, config: { ...s.config, library_pins: pins } } : s))
      client.files.sent = vi.fn(async () => ({ files: [], nextCursor: null, days: 90 })) as never
      render(
        <ClientProvider client={client}>
          <MemoryRouter>
            <SentFiles layout="list" />
          </MemoryRouter>
        </ClientProvider>,
      )
      return client
    }

    it('lists the pins above everything else, newest pin first, each opening its document', async () => {
      library([
        pinOf({
          id: mid('new'),
          title: 'New.pdf',
          path: `/media/${mid('new')}`,
          pinned_at: '2026-12-16T10:00:00.000Z',
        }),
        pinOf({
          id: PAGE_ID,
          kind: 'page',
          title: 'Rota',
          path: `/p/${PAGE_ID}`,
          pinned_at: '2026-12-10T10:00:00.000Z',
        }),
      ])
      const section = await screen.findByRole('region', { name: PIN_TEXT.heading })
      const links = within(section).getAllByRole('link')
      expect(links.map((l) => l.textContent)).toEqual(['New.pdf', 'Rota'])
      expect(links[0]?.getAttribute('href')).toContain(`/media/${mid('new')}`)
      expect(links[1]?.getAttribute('href')).toBe(`/p/${PAGE_ID}`)
      // the section comes before the filters and the list
      const all = screen.getByTestId('sent-files')
      expect(all.firstElementChild).toBe(section)
    })

    it('Unpin removes it from the shared list; Pin again, right there, puts it back as it was', async () => {
      const pin = pinOf()
      const client = library([pin])
      const section = await screen.findByRole('region', { name: PIN_TEXT.heading })
      fireEvent.click(within(section).getByRole('button', { name: PIN_TEXT.unpinLabel(pin.title) }))
      await waitFor(() => expect(pinsOf(client)).toEqual([]))
      fireEvent.click(await within(section).findByRole('button', { name: PIN_TEXT.pinAgainLabel(pin.title) }))
      await waitFor(() => expect(pinsOf(client).map((p) => p.id)).toEqual([pin.id]))
      expect(pinsOf(client)[0]).toMatchObject({ title: pin.title, path: pin.path, kind: pin.kind })
      expect(within(section).getByRole('button', { name: PIN_TEXT.unpinLabel(pin.title) })).toBeTruthy()
    })
  })

  describe('review fixes, round two', () => {
    const card = (client: ReturnType<typeof setup>, a: AttachmentRefT) =>
      render(
        <ClientProvider client={client}>
          <MemoryRouter>
            <MarkdownFileCard att={a} />
          </MemoryRouter>
        </ClientProvider>,
      )

    it('a config_conflict (another pin landed first) is retried once on the new config, so both pins are kept', async () => {
      const client = setup()
      const a = att()
      const other = pinOf({ id: mid('9'), path: `/media/${mid('9')}`, title: 'Other.pdf' })
      card(client, a)
      client.failNextPatchWith('config_conflict')
      fireEvent.click(await screen.findByRole('button', { name: PIN_TEXT.pinLabel('plan.md') }))
      // the config.sync that caused the conflict arrives with the other pin in it
      act(() => {
        client.store.setState((s) =>
          s.config ? { ...s, config: { ...s.config, rev: s.config.rev + 1, library_pins: [other] } } : s,
        )
      })
      await waitFor(() => expect(pinsOf(client).map((p) => p.id)).toEqual([a.media_id, other.id]))
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })
})

describe('open sent fresh load', () => {
  afterEach(() => {
    resetLimits()
    vi.unstubAllGlobals()
  })

  const DAY = 86_400_000
  const fileAged = (days: number, n: string): SentFileT => ({
    message_id: `m_01JBF3V7Q8K2M4N6P8R0S2${n}`,
    thread_id: 'general',
    author: 'agent',
    created_at: new Date(Date.now() - days * DAY).toISOString(),
    index: 0,
    file: {
      media_id: `md_01JBF3V7Q8K2M4N6P8R0S2${n}`,
      kind: 'file',
      role: 'attachment',
      mime: 'application/pdf',
      name: 'report.pdf',
      size: 40 * 1_048_576,
      sha256: 'a'.repeat(64),
    },
    removed: false,
  })

  /** The Library on a fresh load: nothing else on the page has fetched /api/status or noted the limits. */
  function mount(files: SentFileT[], status: () => Response) {
    const probed: string[] = []
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/api/status')) return status()
      probed.push(String(url))
      return new Response(null, { status: 410 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = setup()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ClientProvider client={client}>{children}</ClientProvider>
    )
    const hook = renderHook(() => useOpenSent(files), { wrapper })
    return { ...hook, probed }
  }

  it('fresh load: the Library fetches the relay limits itself, so a 3-day-old file under a 2-day buffer shows as gone', async () => {
    const f = fileAged(3, '0001')
    const { result } = mount([f], () =>
      Response.json(statusOf({ limits: { buffer_days: 2, upload_max_mb: 50 } as never })),
    )
    await waitFor(() => expect(result.current.states[`${f.message_id}:0`]).toBe('gone'), { timeout: t(1000) })
  })
})

// The Files sheet's pages (useSentFiles): Show more appends without repeats, a cursor that comes back unchanged ends the list,
// empty pages the Mac cut short at its scan cap are read through, and a failed Show more says so until a retry succeeds.
// The arrow keys move the type chip.
describe('sent files paging', () => {
  const file = (n: number): SentFileT => ({
    message_id: `m_01JBF3V7Q8K2M4N6P8R0S2${String(n).padStart(4, '0')}`,
    thread_id: 'general',
    author: 'agent',
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, 100_000 - n)).toISOString(),
    index: 0,
    file: {
      media_id: `md_01JBF3V7Q8K2M4N6P8R0S2${String(n).padStart(4, '0')}`,
      kind: 'file',
      role: 'attachment',
      mime: 'text/plain',
      name: `f${n}.txt`,
      size: 7,
      sha256: 'a'.repeat(64),
    },
    removed: false,
  })
  const page = (files: SentFileT[], nextCursor: string | null): FilesSentPage => ({ files, nextCursor, days: 90 })

  function withSent(answers: Array<FilesSentPage | Error>) {
    const client = setup()
    const calls: Array<string | null> = []
    client.files.sent = vi.fn(async ({ cursor }: { cursor: string | null }) => {
      calls.push(cursor)
      const a = answers.shift()
      if (!a) throw new Error('no more answers scripted')
      if (a instanceof Error) throw a
      return a
    }) as never
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ClientProvider client={client}>
        <MemoryRouter>{children}</MemoryRouter>
      </ClientProvider>
    )
    return { client, calls, wrapper }
  }

  describe('useSentFiles paging', () => {
    it('more than one page: Show more appends, and a row sent again is not shown twice', async () => {
      const one = Array.from({ length: 50 }, (_, i) => file(i))
      const { wrapper, calls } = withSent([page(one, 'c1'), page([file(49), file(50), file(51)], null)])
      const { result } = renderHook(() => useSentFiles(), { wrapper })
      await waitFor(() => expect(result.current.files).toHaveLength(50))
      expect(result.current.hasMore).toBe(true)
      await act(async () => result.current.more?.())
      await waitFor(() => expect(result.current.files).toHaveLength(52))
      expect(new Set(result.current.files.map((f) => f.message_id)).size).toBe(52)
      expect(result.current.hasMore).toBe(false)
      expect(calls).toEqual([null, 'c1'])
    })

    it(`empty pages the Mac cut short are read through on their own (up to ${AUTO_PAGES}), so a match further back is found`, async () => {
      const { wrapper, calls } = withSent([page([], 'a'), page([], 'b'), page([file(7)], null)])
      const { result } = renderHook(() => useSentFiles(), { wrapper })
      await waitFor(() => expect(result.current.files.map((f) => f.file.name)).toEqual(['f7.txt']))
      expect(calls).toEqual([null, 'a', 'b'])
      expect(result.current.hasMore).toBe(false)
    })

    it('a failed Show more says so, keeps the list, and the error goes when a retry succeeds', async () => {
      const { wrapper } = withSent([
        page([file(1)], 'c1'),
        new TalosClientError('internal', "Your Mac didn't answer."),
        page([file(2)], null),
      ])
      const { result } = renderHook(() => useSentFiles(), { wrapper })
      await waitFor(() => expect(result.current.files).toHaveLength(1))
      await act(async () => result.current.more?.())
      await waitFor(() => expect(result.current.error).toBe("Your Mac didn't answer."))
      expect(result.current.files).toHaveLength(1)
      await act(async () => result.current.more?.())
      await waitFor(() => expect(result.current.files).toHaveLength(2))
      expect(result.current.error).toBeNull()
    })
  })

  describe('an old file the relay let go', () => {
    const old = (n: number, size: number): SentFileT => ({
      ...file(n),
      created_at: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      file: { ...file(n).file, size },
    })
    function mount(files: SentFileT[]) {
      const client = setup()
      const asked: string[] = []
      ;(client as unknown as { fetchMedia: (id: string) => void }).fetchMedia = (id: string) => {
        asked.push(id)
        setTimeout(() => client.emit('media.ready', { media_id: id } as never), 0)
      }
      const gone = new Set(files.map((f) => f.file.media_id))
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          const id = /md_[0-9A-Z]+/.exec(url)?.[0] ?? ''
          // the relay has it again once the Mac was asked for it
          return { ok: !gone.has(id) || asked.includes(id), status: !gone.has(id) || asked.includes(id) ? 200 : 410 }
        }),
      )
      const wrapper = ({ children }: { children: ReactNode }) => (
        <ClientProvider client={client}>{children}</ClientProvider>
      )
      const hook = renderHook(() => useOpenSent(files), { wrapper })
      return { hook, asked }
    }

    it('a small one is asked back from the Mac at once, so its row is a link again (one tap opens it)', async () => {
      const small = old(1, 1000)
      const { hook, asked } = mount([small])
      await waitFor(() => expect(asked).toEqual([small.file.media_id]))
      await waitFor(() => expect(hook.result.current.states).toEqual({}))
      vi.unstubAllGlobals()
    })
  })

  it('does not offer a restore retry after the Mac confirms permanent removal', async () => {
    const old = { ...file(1), created_at: new Date(Date.now() - 10 * 86400000).toISOString() }
    const { client, wrapper } = withSent([page([old], null)])
    const request = vi.fn()
    Object.assign(client, { fetchMedia: request })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 410 })))
    try {
      render(<SentFiles layout="list" />, { wrapper })
      await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
      await act(async () =>
        client.emit('error', {
          code: 'media_removed',
          media_id: old.file.media_id,
          message: 'Removed after 7 days.',
        } as never),
      )
      const retry = screen.queryByRole('button', { name: /f1\.txt/ })
      if (retry) fireEvent.click(retry)
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each(['list', 'table'] as const)(
    'says the relay has no room for a file the Mac sent back, and a tap asks again (%s)',
    async (layout) => {
      const old = { ...file(1), created_at: new Date(Date.now() - 10 * 86400000).toISOString() }
      const { client, wrapper } = withSent([page([old], null)])
      const request = vi.fn()
      Object.assign(client, { fetchMedia: request })
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 410 })))
      try {
        render(<SentFiles layout={layout} />, { wrapper })
        await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
        await act(async () =>
          client.emit('error', {
            code: RELAY_STORAGE_LOW.error,
            media_id: old.file.media_id,
            message: RELAY_STORAGE_LOW.message,
          } as never),
        )
        expect(screen.getByTestId('sent-file').textContent).toContain(RELAY_STORAGE_LOW.message)
        fireEvent.click(screen.getByRole('button', { name: /f1\.txt/ }))
        expect(request).toHaveBeenCalledTimes(2)
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )
})

// Where Thread files is offered: the sidebar, the phone menu, and each thread's settings sheet, which opens that thread's
// folder (/files?t=<id>). A Mac that does not list folders (no files/1) is offered none of them.
describe('thread files entry', () => {
  afterEach(() => {
    cleanup()
    usePhonePanel.setState({ open: null })
  })

  /** The fake Mac with files/1 taken out of its hello. */
  function withoutFiles(c: FakeClient): FakeClient {
    const p = c.store.getState().presence
    if (!p) throw new Error('no presence')
    c.store.setState({ presence: { ...p, features: (p.features ?? []).filter((f) => f !== 'files/1') } })
    return c
  }

  function sheet(c: FakeClient) {
    const thread = c.store.getState().threads.find((t) => t.id === 'general')
    if (!thread) throw new Error('no general thread')
    return render(
      <ClientProvider client={c}>
        <MemoryRouter initialEntries={['/t/general']}>
          <ThreadOverviewPage thread={thread} tab="settings" />
          <Where />
        </MemoryRouter>
      </ClientProvider>,
    )
  }

  function setLayout(layout: 'phone' | 'wide') {
    const was = window.matchMedia
    window.matchMedia = ((q: string) => ({
      matches: q.includes(layout === 'wide' ? 'min-width: 768px' : 'max-width: 767px'),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia
    onTestFinished(() => {
      window.matchMedia = was
    })
  }

  async function openFolder(layout: 'phone' | 'wide') {
    setLayout(layout)
    const client = setup({
      files: { root: '/project', files: { 'ملاحظات-🌙.txt': 'First file', 'other.txt': 'Second file' } },
    })
    const router = createMemoryRouter([{ path: '/files', element: <ThreadFilesScreen /> }], {
      initialEntries: ['/files'],
    })
    render(
      <ClientProvider client={client}>
        <RouterProvider router={router} />
      </ClientProvider>,
    )
    await userEvent.click(screen.getByRole('link', { name: 'General folder' }))
    return router
  }

  describe('Thread files entry points', () => {
    it('Back from a phone preview returns to the folder before leaving it', async () => {
      const router = await openFolder('phone')
      const file = { name: 'ملاحظات-🌙.txt' }
      await userEvent.click(await screen.findByRole('treeitem', file))
      expect(screen.getByTestId('files-viewer').textContent).toContain('First file')
      expect(screen.getByRole('button', { name: 'All files' })).toBeTruthy()

      await act(() => router.navigate(-1))
      expect(router.state.location.search).toBe('?t=general')
      expect(screen.getByRole('treeitem', file)).toBeTruthy()
      expect(screen.getByRole('treeitem', { name: 'other.txt' })).toBeTruthy()

      await act(() => router.navigate(1))
      expect(screen.getByTestId('files-viewer').textContent).toContain('First file')
      await userEvent.click(screen.getByRole('button', { name: 'All files' }))
      expect(screen.getByRole('treeitem', file)).toBeTruthy()
      await act(() => router.navigate(-1))
      expect(screen.getByRole('link', { name: 'General folder' })).toBeTruthy()
    })

    it("the thread settings sheet opens that thread's folder", async () => {
      const view = sheet(setup())
      await userEvent.click(await view.findByRole('button', { name: 'Thread files' }))
      expect(screen.getByTestId('where').textContent).toBe('/files?t=general')
    })

    it('a Mac without thread folders is offered none of them', async () => {
      const view = sheet(withoutFiles(setup()))
      await view.findByRole('button', { name: 'Search this thread' })
      expect(view.queryByRole('button', { name: 'Thread files' })).toBeNull()
      cleanup()
      renderWith(<Sidebar />, withoutFiles(setup()), '/', '/')
      fireEvent.keyDown(screen.getByRole('button', { name: /^Settings/ }), { key: 'ArrowUp' }) // opens the sidebar's menu
      await screen.findByRole('menuitem', { name: 'Nyx' })
      expect(screen.queryByRole('menuitem', { name: 'Thread files' })).toBeNull()
    })

    it('offers a phone file-picker upload into the folder of the file on view', async () => {
      const was = window.matchMedia
      window.matchMedia = ((media: string) => ({
        media,
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      })) as unknown as typeof window.matchMedia
      onTestFinished(() => {
        window.matchMedia = was
      })
      renderWith(<ThreadFilesScreen />, setup(), '/files?t=general', '/files')
      expect(await screen.findByRole('button', { name: 'Upload a file to this folder' })).toBeTruthy()
      fireEvent.click(await screen.findByRole('treeitem', { name: 'docs' }))
      fireEvent.click(await screen.findByRole('treeitem', { name: 'notes.txt' }))
      await screen.findByText('Plain notes.')
      const target = screen.queryByRole('button', { name: 'Upload a file to docs' })
      fireEvent.click(screen.getByRole('button', { name: 'All files' }))
      expect(await screen.findByRole('button', { name: 'Upload a file to this folder' })).toBeTruthy()
      expect(target).toBeTruthy()
    })

    it('returns to the previous screen on Back after leaving a folder via All thread files', async () => {
      render(
        <ClientProvider client={setup()}>
          <MemoryRouter initialEntries={['/t/general', '/files']} initialIndex={1}>
            <ThreadFilesScreen />
            <Where />
            <Back />
          </MemoryRouter>
        </ClientProvider>,
      )
      fireEvent.click(await screen.findByRole('link', { name: 'General folder' }))
      expect(screen.getByTestId('where').textContent).toBe('/files?t=general')
      fireEvent.click(screen.getByRole('link', { name: 'All thread files' }))
      expect(screen.getByTestId('where').textContent).toBe('/files')
      await userEvent.click(screen.getByRole('button', { name: 'Browser Back' }))
      expect(screen.getByTestId('where').textContent).toBe('/t/general')
    })
  })
})
