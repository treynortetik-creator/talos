import { type AttachmentRefT, type LibraryPinT, newId, type SentFileT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PIN_TEXT } from '../../src/features/files/pins.tsx'
import { useOpenSent } from '../../src/features/files/useOpenSent.ts'
import { useSentFiles } from '../../src/features/files/useSentFiles.ts'
import { MarkdownFileCard } from '../../src/features/threads/MarkdownFileCard.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FilesSentPage } from '../../src/lib/v2Client.ts'
import { setup } from '../cards/helpers.tsx'

const H = (c: string) => c.repeat(64)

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
})
