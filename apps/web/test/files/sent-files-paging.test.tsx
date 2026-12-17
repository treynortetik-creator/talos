// The Files sheet's pages (useSentFiles): Show more appends without repeats, a cursor that comes back unchanged ends the list,
// empty pages the Mac cut short at its scan cap are read through, and a failed Show more says so until a retry succeeds.
// The arrow keys move the type chip.
import type { SentFileT } from '@talos-app/protocol'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { SentFiles } from '../../src/features/files/SentFiles.tsx'
import { useOpenSent } from '../../src/features/files/useOpenSent.ts'
import { AUTO_PAGES, useSentFiles } from '../../src/features/files/useSentFiles.ts'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import type { FilesSentPage } from '../../src/lib/v2Client.ts'
import { setup } from '../cards/helpers.tsx'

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

  it('a cursor that comes back unchanged ends the list (no endless Show more)', async () => {
    const { wrapper } = withSent([page([file(1)], 'same'), page([file(1)], 'same')])
    const { result } = renderHook(() => useSentFiles(), { wrapper })
    await waitFor(() => expect(result.current.hasMore).toBe(true))
    await act(async () => result.current.more?.())
    await waitFor(() => expect(result.current.hasMore).toBe(false))
    expect(result.current.files).toHaveLength(1)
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

describe('the type chips', () => {
  it('are one tab stop, and the arrow keys move the choice', async () => {
    const { client } = withSent([page([file(1)], null), page([], null), page([], null)])
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <SentFiles layout="list" />
        </MemoryRouter>
      </ClientProvider>,
    )
    const all = await screen.findByRole('radio', { name: 'All' })
    expect(all.getAttribute('aria-checked')).toBe('true')
    expect(all.tabIndex).toBe(0)
    expect(screen.getByRole('radio', { name: 'Pages' }).tabIndex).toBe(-1)
    fireEvent.keyDown(all, { key: 'ArrowRight' })
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Pages' }).getAttribute('aria-checked')).toBe('true'))
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Pages' }), { key: 'ArrowLeft' })
    await waitFor(() => expect(screen.getByRole('radio', { name: 'All' }).getAttribute('aria-checked')).toBe('true'))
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

  it('a big one waits for a tap: "on your Mac", then asked back on the tap', async () => {
    const big = old(2, 9_000_000)
    const { hook, asked } = mount([big])
    await waitFor(() => expect(Object.values(hook.result.current.states)).toEqual(['gone']))
    expect(asked).toEqual([])
    await act(async () => void (await hook.result.current.getBack(big)))
    expect(asked).toEqual([big.file.media_id])
    expect(hook.result.current.states).toEqual({})
    vi.unstubAllGlobals()
  })
})

it('Escape from a Library page preview leaves the Library sheet open', async () => {
  const { FilesSheet } = await import('../../src/features/files/FilesSheet.tsx')
  const hash = 'c'.repeat(64)
  const at = new Date().toISOString()
  const entry = {
    id: 'pg_01JBF3V7Q8K2M4N6P8R0S2T4AB',
    title: 'Agenda',
    thread_id: 'general',
    created_at: at,
    updated_at: at,
    current: hash,
    versions: [{ hash, bytes: 24, at }],
    share: null,
  }
  vi.stubGlobal('fetch', async () =>
    Response.json({
      pages: [entry],
      used_bytes: 24,
      max_bytes: 1000,
      max_pages: 10,
    }),
  )
  try {
    const { wrapper } = withSent([page([], null)])
    const onOpenChange = vi.fn()
    render(<FilesSheet threadId="general" open onOpenChange={onOpenChange} />, { wrapper })
    fireEvent.click(await screen.findByRole('button', { name: /Agenda/ }))
    const preview = screen.getByRole('dialog', { name: 'Agenda' })
    fireEvent.keyDown(preview.querySelector('button')!, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Agenda' })).toBeNull()
    expect(onOpenChange).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('Escape clears the Library filter and leaves its sheet open', async () => {
  const { FilesSheet } = await import('../../src/features/files/FilesSheet.tsx')
  const { wrapper } = withSent([page([], null)])
  const onOpenChange = vi.fn()
  render(<FilesSheet threadId="general" open onOpenChange={onOpenChange} />, { wrapper })
  const box = screen.getByRole('searchbox', { name: 'Search names' }) as HTMLInputElement
  fireEvent.change(box, { target: { value: 'invoice' } })
  fireEvent.keyDown(box, { key: 'Escape' })
  expect(box.value).toBe('')
  expect(onOpenChange).not.toHaveBeenCalled()
})

it('drops files from a deleted thread when the Library reconnects', async () => {
  const data = await import('../../src/features/pages/pagesData.ts')
  const pages = vi.spyOn(data, 'fetchAllPages').mockResolvedValue([])
  try {
    const { client, wrapper } = withSent([])
    const thread = 'project-notes'
    const oldFile = { ...file(1), thread_id: thread }
    const initial = client.store.getState().threads
    const general = initial.find((t) => t.id === 'general')!
    client.store.setState({ threads: [...initial, { ...general, id: thread, name: 'Project notes' }] })
    client.files.sent = async () =>
      page(client.store.getState().threads.some((t) => t.id === thread) ? [oldFile] : [], null)
    render(<SentFiles layout="table" />, { wrapper })
    expect(await screen.findByRole('link', { name: 'Project notes' })).toBeTruthy()
    await act(async () =>
      client.store.setState((s) => ({
        threads: initial,
        readySeq: (s.readySeq ?? 0) + 1,
      })),
    )
    expect(pages).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.queryByRole('link', { name: 'f1.txt' })).toBeNull())
  } finally {
    pages.mockRestore()
  }
})

it('requests a missing media ID once when two messages reference it', async () => {
  const old = new Date(Date.now() - 10 * 86400000).toISOString()
  const first = { ...file(1), created_at: old }
  const second = { ...file(2), created_at: old, file: first.file }
  const { client, wrapper } = withSent([])
  const request = vi.fn()
  Object.assign(client, { fetchMedia: request })
  const head = vi.fn().mockResolvedValue({ ok: false, status: 410 })
  vi.stubGlobal('fetch', head)
  try {
    const rows = [first, second]
    const hook = renderHook(() => useOpenSent(rows), { wrapper })
    await waitFor(() => expect(Object.values(hook.result.current.states)).toEqual(['fetching', 'fetching']))
    head.mockResolvedValue({ ok: true, status: 200 })
    await act(async () => client.emit('media.ready', { media_id: first.file.media_id } as never))
    expect(hook.result.current.states).toEqual({})
    expect(request.mock.calls).toEqual([[first.file.media_id]])
  } finally {
    vi.unstubAllGlobals()
  }
})

it('keeps a published page visible when Show more finds its first file', async () => {
  const data = await import('../../src/features/pages/pagesData.ts')
  const at = new Date(Date.parse(file(1).created_at) - 86400000).toISOString()
  const hash = 'c'.repeat(64)
  const pages = vi.spyOn(data, 'fetchAllPages').mockResolvedValue([
    {
      id: 'pg_01JBF3V7Q8K2M4N6P8R0S2T4AB',
      title: 'Agenda',
      thread_id: 'general',
      created_at: at,
      updated_at: at,
      current: hash,
      versions: [{ hash, bytes: 24, at }],
      share: null,
    },
  ])
  try {
    const empty = Array.from({ length: AUTO_PAGES + 1 }, (_, i) => page([], `cursor${i}`))
    const { wrapper } = withSent([...empty, page([file(1)], 'older')])
    const hook = renderHook(() => useSentFiles(), { wrapper })
    await waitFor(() => expect(hook.result.current.hasMore).toBe(true))
    const shown = hook.result.current.rows.map((r) => r.key)
    await act(async () => hook.result.current.more?.())
    expect(hook.result.current.files.map((f) => f.file.name)).toEqual(['f1.txt'])
    expect(hook.result.current.rows.map((r) => r.key)).toEqual(expect.arrayContaining(shown))
  } finally {
    pages.mockRestore()
  }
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

it('waits for published pages before announcing an empty Library', async () => {
  const pages = await import('../../src/features/pages/pagesData.ts')
  const gate = Promise.withResolvers<Awaited<ReturnType<typeof pages.fetchAllPages>>>()
  const fetchPages = vi.spyOn(pages, 'fetchAllPages').mockReturnValue(gate.promise)
  try {
    const { wrapper, calls } = withSent([page([], null)])
    render(<SentFiles layout="list" />, { wrapper })
    await act(async () => {})
    expect(calls).toEqual([null])
    expect(fetchPages).toHaveBeenCalled()
    const premature = screen.queryByText(/hasn't sent you any pages or files yet/)?.textContent
    const at = new Date().toISOString()
    const hash = 'a'.repeat(64)
    await act(async () =>
      gate.resolve([
        {
          id: 'pg_01JBF3V7Q8K2M4N6P8R0S20001',
          title: 'Project notes',
          thread_id: 'general',
          created_at: at,
          updated_at: at,
          current: hash,
          versions: [{ hash, bytes: 20, at }],
          share: null,
        },
      ]),
    )
    expect(await screen.findByRole('button', { name: /Project notes/ })).toBeTruthy()
    expect(premature).toBeUndefined()
  } finally {
    await act(async () => gate.resolve([]))
    fetchPages.mockRestore()
  }
})

it('stops checking restored media when the file list closes', async () => {
  const { client, wrapper } = withSent([])
  const f = { ...file(1), created_at: new Date(Date.now() - 10 * 86400000).toISOString() }
  const request = vi.fn()
  Object.assign(client, { fetchMedia: request })
  const head = vi.fn().mockResolvedValue({ ok: false, status: 410 })
  vi.stubGlobal('fetch', head)
  // the Library also asks /api/status for the relay limits; only the file probes are counted here
  const mediaProbes = () => head.mock.calls.filter(([u]) => !String(u).includes('/api/status')).length
  try {
    const rows = [f]
    const hook = renderHook(() => useOpenSent(rows), { wrapper })
    await waitFor(() => expect(request).toHaveBeenCalledWith(f.file.media_id))
    expect(mediaProbes()).toBe(1)
    hook.unmount()
    await act(async () => client.emit('media.ready', { media_id: f.file.media_id } as never))
    expect(mediaProbes()).toBe(1)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('stops scanning older history after Library unmounts', async () => {
  const { client, wrapper } = withSent([])
  const pending = Promise.withResolvers<FilesSentPage>()
  const sent = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(page([], null))
  client.files.sent = sent
  const hook = renderHook(() => useSentFiles(), { wrapper })
  expect(sent).toHaveBeenCalledTimes(1)
  hook.unmount()
  await act(async () => pending.resolve(page([], 'older')))
  expect(sent).toHaveBeenCalledTimes(1)
})
