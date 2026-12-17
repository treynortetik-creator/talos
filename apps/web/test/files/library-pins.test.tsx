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
import { FileChip } from '../../src/features/threads/Attachments.tsx'
import { MarkdownFileCard } from '../../src/features/threads/MarkdownFileCard.tsx'
import { TextFileCard } from '../../src/features/threads/TextFileCard.tsx'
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

  it('a Markdown file card has it too, and pins the file by its media id', async () => {
    const client = setup()
    const a = att()
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <MarkdownFileCard att={a} />
        </MemoryRouter>
      </ClientProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: PIN_TEXT.pinLabel('plan.md') }))
    await waitFor(() => expect(pinsOf(client)).toHaveLength(1))
    expect(pinsOf(client)[0]).toMatchObject({
      id: a.media_id,
      kind: 'file',
      title: 'plan.md',
      path: `/media/${a.media_id}`,
      mime: 'text/markdown',
      size: 100,
    })
  })

  it('a refused save says so and leaves the button as it was (never a silent Unpin)', async () => {
    const client = setup()
    client.failNextPatchWith('config_field_forbidden')
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <MarkdownFileCard att={att()} />
        </MemoryRouter>
      </ClientProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: PIN_TEXT.pinLabel('plan.md') }))
    expect((await screen.findByRole('alert')).textContent).toContain("can't be changed")
    expect(screen.getByRole('button', { name: PIN_TEXT.pinLabel('plan.md') })).toBeTruthy()
    expect(pinsOf(client)).toEqual([])
  })

  it('a pin made on another device shows here as Unpin (the same shared list)', async () => {
    const client = setup()
    const a = att()
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <MarkdownFileCard att={a} />
        </MemoryRouter>
      </ClientProvider>,
    )
    await screen.findByRole('button', { name: PIN_TEXT.pinLabel('plan.md') })
    act(() => {
      client.store.setState((s) =>
        s.config ? { ...s, config: { ...s.config, library_pins: [pinOf({ id: a.media_id, title: 'plan.md' })] } } : s,
      )
    })
    await screen.findByRole('button', { name: PIN_TEXT.unpinLabel('plan.md') })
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

  it('with nothing pinned, says how to pin', async () => {
    library([])
    const section = await screen.findByRole('region', { name: PIN_TEXT.heading })
    expect(section.textContent).toContain(PIN_TEXT.empty)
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

  it('a refused Unpin keeps the row and says why', async () => {
    const pin = pinOf()
    const client = library([pin])
    client.failNextPatchWith('mac_offline')
    const section = await screen.findByRole('region', { name: PIN_TEXT.heading })
    fireEvent.click(within(section).getByRole('button', { name: PIN_TEXT.unpinLabel(pin.title) }))
    expect((await within(section).findByRole('alert')).textContent).toBeTruthy()
    expect(pinsOf(client).map((p) => p.id)).toEqual([pin.id])
    expect(within(section).getByRole('button', { name: PIN_TEXT.unpinLabel(pin.title) })).toBeTruthy()
  })
})

describe('review fixes', () => {
  const docx = (): AttachmentRefT => ({
    media_id: newId('md'),
    kind: 'file',
    role: 'attachment',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    name: 'report.docx',
    size: 100,
    sha256: 'a'.repeat(64),
  })
  const inLibrary = (pins: LibraryPinT[]) => {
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

  it('a pinned PDF opens in the PDF viewer, and a pinned HTML file in its sandboxed page, as the file list does', async () => {
    const pdf = pinOf({
      id: mid('pdf'),
      title: 'a.pdf',
      path: `/media/${mid('pdf')}`,
      mime: 'application/pdf',
      size: 10,
    })
    const html = pinOf({ id: mid('8'), title: 'b.html', path: `/media/${mid('8')}`, mime: 'text/html', size: 10 })
    inLibrary([pdf, html])
    const section = await screen.findByRole('region', { name: PIN_TEXT.heading })
    const hrefs = within(section)
      .getAllByRole('link')
      .map((l) => l.getAttribute('href'))
    expect(hrefs[0]).toBe(`/pdf/${mid('pdf')}?size=10`)
    expect(hrefs[1]).toContain(`/media/${mid('8')}/page`)
  })

  it('a pinned file the relay no longer has is not a dead link: it is a button that asks the Mac', async () => {
    vi.stubGlobal('fetch', async (_u: string, init?: RequestInit) =>
      init?.method === 'HEAD' ? new Response(null, { status: 410 }) : new Response('', { status: 200 }),
    )
    inLibrary([pinOf({ mime: 'text/plain', size: 10 })])
    const section = await screen.findByRole('region', { name: PIN_TEXT.heading })
    await waitFor(() => expect(within(section).queryAllByRole('link')).toHaveLength(0))
    expect(within(section).getByText('Budget.pdf').closest('button')).toBeTruthy()
  })

  it('the Pinned section is capped in height and scrolls, so many pins cannot squeeze the file list', async () => {
    inLibrary(
      Array.from({ length: 30 }, (_, i) =>
        pinOf({ id: mid(`${i}`), path: `/media/${mid(`${i}`)}`, title: `Doc ${i}` }),
      ),
    )
    const section = await screen.findByRole('region', { name: PIN_TEXT.heading })
    expect(section.className).toMatch(/max-h-/)
    expect(section.className).toContain('overflow-y-auto')
  })

  it('a file chip (docx, zip, ...) has Pin in Library too', async () => {
    const client = setup()
    const a = docx()
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <FileChip att={a} />
        </MemoryRouter>
      </ClientProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: PIN_TEXT.pinLabel('report.docx') }))
    await waitFor(() => expect(pinsOf(client)).toHaveLength(1))
    expect(pinsOf(client)[0]).toMatchObject({ id: a.media_id, mime: a.mime, size: 100 })
  })

  it('on a card the pin button sits in a row that wraps (text card, page card)', async () => {
    const client = setup()
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <TextFileCard att={{ ...att(), name: 'notes.txt', mime: 'text/plain' }} fallback={null} />
        </MemoryRouter>
      </ClientProvider>,
    )
    const pin = await screen.findByRole('button', { name: PIN_TEXT.pinLabel('notes.txt') })
    expect(pin.parentElement?.className).toContain('flex-wrap')
    cleanup()
    render(
      <ClientProvider client={setup()}>
        <MemoryRouter>
          <PageCard pageRef={{ page_id: PAGE_ID, title: 'x', version: H('c') }} threadId="trip" nowMs={0} />
        </MemoryRouter>
      </ClientProvider>,
    )
    const pin2 = await screen.findByRole('button', { name: PIN_TEXT.pinLabel('Trip budget (final)') })
    expect(pin2.parentElement?.className).toContain('flex-wrap')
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

  it('a second conflict says so and changes nothing (one retry, not a loop)', async () => {
    const client = setup()
    card(client, att())
    const patch = vi.spyOn(client, 'patchConfig')
    patch.mockRejectedValue(Object.assign(new Error('x'), { code: 'config_conflict', name: 'TalosClientError' }))
    fireEvent.click(await screen.findByRole('button', { name: PIN_TEXT.pinLabel('plan.md') }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(patch.mock.calls.length).toBeLessThanOrEqual(2)
    expect(pinsOf(client)).toEqual([])
  })

  it('at 200 pins the button says so, sends nothing and evicts nothing', async () => {
    const client = setup()
    const full = Array.from({ length: 200 }, (_, i) => pinOf({ id: mid(`f${i}`), path: `/media/${mid(`f${i}`)}` }))
    client.store.setState((s) => (s.config ? { ...s, config: { ...s.config, library_pins: full } } : s))
    const patch = vi.spyOn(client, 'patchConfig')
    card(client, att())
    fireEvent.click(await screen.findByRole('button', { name: PIN_TEXT.pinLabel('plan.md') }))
    expect((await screen.findByRole('alert')).textContent).toBe(PIN_TEXT.full)
    expect(PIN_TEXT.full).toBe('You have 200 pins. Unpin one first.')
    expect(patch).not.toHaveBeenCalled()
    expect(pinsOf(client)).toHaveLength(200)
  })
})
