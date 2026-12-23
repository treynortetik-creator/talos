// @vitest-environment jsdom
// Pin in Library (#1819): a Pin in Library button on a page or file card in the chat (next to Expand and Open in new tab), a
// Pinned section at the top of the Library (Unpin, then Pin again), and the list kept in config.json (`library_pins`) so every
// device sees it. Real components and the fake client's real config.patch path; fetch is stubbed.
import { type AttachmentRefT, type LibraryPinT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PIN_TEXT } from '../../src/features/files/pins.tsx'
import { SentFiles } from '../../src/features/files/SentFiles.tsx'
import { PageCard } from '../../src/features/pages/PageCard.tsx'
import { MarkdownFileCard } from '../../src/features/threads/MarkdownFileCard.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

const H = (c: string) => c.repeat(64)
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
      pinOf({ id: mid('new'), title: 'New.pdf', path: `/media/${mid('new')}`, pinned_at: '2026-12-16T10:00:00.000Z' }),
      pinOf({ id: PAGE_ID, kind: 'page', title: 'Rota', path: `/p/${PAGE_ID}`, pinned_at: '2026-12-10T10:00:00.000Z' }),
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
