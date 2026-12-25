import type { PageRefT } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppViewCard } from '../../src/features/apps/AppViewCard.tsx'
import { resetSlots } from '../../src/features/apps/liveSlots.ts'
import { HTML_FRAME_TEXT } from '../../src/features/pages/HtmlFrameCard.tsx'
import { PAGE_CARD_TEXT, PageCard } from '../../src/features/pages/PageCard.tsx'
import { PAGES_TEXT } from '../../src/features/pages/pagesData.ts'
import { fetchTimeoutFor } from '../../src/features/threads/media.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { makeView } from '../apps/helpers.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

const H = (c: string) => c.repeat(64)

// The page card in the chat (org pages, phase 1), drawn for a message's `page` (page_id, title, version). The message is not
// trusted for anything but which page to ask about (a thread session can mint it): the card shows only once GET /api/pages/:id
// says the page is this thread's, with the relay's title, version count and share, never the message's. A 404 says the page
// was deleted; a version the page no longer lists is called older; the card shows the current page inline in the sandboxed
// frame from /p/<id>/frame, with Open in new tab (/p/<id>), Download (/p/<id>/download) and Expand; there is no Share button until sharing exists.
describe('page card', () => {
  const NOW = Date.parse('2026-11-11T12:00:00.000Z')
  const ID = 'pg_01JBF3V7Q8K2M4N6P8R0S2T4AB'
  const REF: PageRefT = { page_id: ID, title: 'Trip budget', version: H('c') }
  const info = (over: Record<string, unknown> = {}) => ({
    id: ID,
    title: 'Trip budget (final)',
    thread_id: 'trip',
    created_at: '2026-11-10T09:00:00.000Z',
    updated_at: '2026-11-11T09:00:00.000Z',
    current: H('c'),
    versions: [
      { hash: H('c'), bytes: 4096, at: '2026-11-11T09:00:00.000Z' },
      { hash: H('b'), bytes: 4000, at: '2026-11-10T12:00:00.000Z' },
      { hash: H('a'), bytes: 3900, at: '2026-11-10T09:00:00.000Z' },
    ],
    share: null,
    ...over,
  })

  let urls: string[]
  function relay(answer: () => Response) {
    urls = []
    vi.stubGlobal('fetch', async (u: string) => {
      urls.push(String(u))
      return answer()
    })
  }
  const show = (ref: PageRefT = REF, threadId = 'trip') =>
    renderWith(<PageCard pageRef={ref} threadId={threadId} nowMs={NOW} />, setup())
  const card = () => screen.getByTestId('page-card')
  const chip = () => card().querySelector('[data-chip="share"]')?.textContent

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  describe('the page card', () => {
    it("shows the relay's page, not the message's words: its live title, which version, and who can open it", async () => {
      relay(() => Response.json(info()))
      show()
      const c = await screen.findByTestId('page-card')
      expect(urls[0]).toBe(`/api/pages/${ID}`)
      expect(within(c).getByRole('heading').textContent).toBe('Trip budget (final)') // not the message's "Trip budget"
      expect(c.textContent).toContain('Newest version')
      expect(chip()).toBe(PAGES_TEXT.share.you)
      expect(screen.queryByTestId('page-older')).toBeNull()
    })

    it("draws nothing for another thread's page: a session cannot pass one off as its own", async () => {
      relay(() => Response.json(info({ thread_id: 'work' })))
      show()
      await waitFor(() => expect(urls).toHaveLength(1))
      await new Promise((r) => setTimeout(r, 0))
      expect(screen.queryByTestId('page-card')).toBeNull()
      expect(screen.queryByRole('link')).toBeNull()
      expect(document.querySelector('iframe')).toBeNull()
    })

    it('a page the relay no longer has says it was deleted, without the title the message claimed, and has no Open', async () => {
      relay(() => new Response('{}', { status: 404 }))
      show()
      const gone = await screen.findByTestId('page-missing')
      expect(gone.textContent).toBe(PAGES_TEXT.missing)
      expect(document.body.textContent).not.toContain('Trip budget')
      expect(screen.queryByRole('link')).toBeNull()
      expect(document.querySelector('iframe')).toBeNull()
    })

    it('a message about a kept version that is no longer current says it is about an older one', async () => {
      relay(() => Response.json(info({ current: H('a') })))
      show()
      expect((await screen.findByTestId('page-older')).textContent).toBe(PAGE_CARD_TEXT.older)
      expect(card().textContent).toContain('Earlier version restored')
    })

    it('the share chip follows the page now: org, people, and a share that ended', async () => {
      relay(() =>
        Response.json(
          info({ share: { scope: 'org', emails: [], shared_at: '2026-11-10T00:00:00.000Z', expires_at: null } }),
        ),
      )
      show()
      await waitFor(() => expect(chip()).toBe(PAGES_TEXT.share.org))
      cleanup()
      const people = {
        scope: 'people',
        emails: ['alex@example.com'],
        shared_at: '2026-11-10T00:00:00.000Z',
        expires_at: '2026-12-01T00:00:00.000Z',
      }
      relay(() => Response.json(info({ share: people })))
      show()
      await waitFor(() => expect(chip()).toBe('1 person'))
      cleanup()
      relay(() => Response.json(info({ share: { ...people, expires_at: '2026-11-01T00:00:00.000Z' } })))
      show()
      await waitFor(() => expect(chip()).toBe(PAGES_TEXT.share.ended))
    })

    it('shows the page inline in the sandboxed frame from the relay frame route, lazy, with no Open button', async () => {
      relay(() => Response.json(info()))
      show()
      const c = await screen.findByTestId('page-card')
      const frame = c.querySelector('iframe') as HTMLIFrameElement
      expect(frame.getAttribute('src')).toBe(`/p/${ID}/frame`)
      expect(frame.getAttribute('loading')).toBe('lazy')
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts') // opaque origin: never allow-same-origin
      expect(frame.getAttribute('title')).toBe('Trip budget (final)')
      expect(within(c).queryByRole('button', { name: /^Open/ })).toBeNull()
    })

    it('Open in new tab is the relay wrapper page in a tab of its own; Download is the relay download route', async () => {
      relay(() => Response.json(info()))
      show()
      const tab = await screen.findByRole('link', { name: HTML_FRAME_TEXT.newTabLabel('Trip budget (final)') })
      expect(tab.getAttribute('href')).toBe(`/p/${ID}`)
      expect(tab.getAttribute('target')).toBe('_blank')
      expect(tab.getAttribute('rel')).toBe('noopener noreferrer')
      const dl = await screen.findByRole('link', { name: HTML_FRAME_TEXT.downloadLabel('Trip budget (final)') })
      expect(screen.queryByTestId('page-no-download')).toBeNull()
      expect(dl.getAttribute('href')).toBe(`/p/${ID}/download`)
      expect(dl.getAttribute('download')).toBe('Trip budget (final).html')
    })

    it('Expand opens the page full screen in a second sandboxed frame, closes on Escape, and focus goes back to Expand', async () => {
      vi.stubGlobal('requestAnimationFrame', (f: () => void) => setTimeout(f, 0))
      relay(() => Response.json(info()))
      show()
      const expand = await screen.findByRole('button', { name: HTML_FRAME_TEXT.expandLabel('Trip budget (final)') })
      fireEvent.click(expand)
      const dialog = screen.getByRole('dialog', { name: 'Trip budget (final)' })
      const frame = dialog.querySelector('iframe') as HTMLIFrameElement
      expect(frame.getAttribute('src')).toBe(`/p/${ID}/frame`)
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
      fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(screen.queryByRole('dialog')).toBeNull()
      await waitFor(() => expect(document.activeElement).toBe(expand))
    })
  })
})

// A published page's card whose fetch failed (the phone woke before its network) is asked for again when the relay connection
// is ready again (`readySeq` moves), without leaving the thread. An answer, a deleted page's 404 among them, is final.
describe('page card reconnect', () => {
  const H = 'c'.repeat(64)
  const ID = 'pg_01JBF3V7Q8K2M4N6P8R0S2T4AB'
  const REF: PageRefT = { page_id: ID, title: 'Trip budget', version: H }
  const INFO = {
    id: ID,
    title: 'Trip budget',
    thread_id: 'trip',
    created_at: '2026-11-10T09:00:00.000Z',
    updated_at: '2026-11-11T09:00:00.000Z',
    current: H,
    versions: [{ hash: H, bytes: 4096, at: '2026-11-11T09:00:00.000Z' }],
    share: null,
  }
  const down = () => Promise.reject(new TypeError('Failed to fetch'))

  /** Every ask the card made, as `GET /api/...`; `answer` decides each one. */
  let asked: string[]
  let answer: (ask: string) => Promise<Response>
  function start(threadId = 'trip'): FakeClient {
    asked = []
    vi.stubGlobal('fetch', (u: string, init?: RequestInit) => {
      const ask = `${init?.method ?? 'GET'} ${u}`
      asked.push(ask)
      return answer(ask)
    })
    const client = setup()
    client.store.setState({ connection: 'offline' })
    renderWith(<PageCard pageRef={REF} threadId={threadId} />, client)
    return client
  }
  const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 20)))
  /** What every reconnect does to the store. */
  const reconnect = async (client: FakeClient) => {
    act(() => client.store.setState((s) => ({ connection: 'online', readySeq: (s.readySeq ?? 0) + 1 })))
    await settle()
  }
  const pageAsks = () => asked.filter((a) => a === `GET /api/pages/${ID}`).length

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('the page card shows once the connection is back, without leaving the thread', async () => {
    answer = down
    const client = start()
    await settle()
    expect(pageAsks()).toBe(1)
    expect(screen.queryByTestId('page-card')).toBeNull()

    answer = async () => Response.json(INFO)
    await reconnect(client)
    expect(screen.queryByTestId('page-card')).not.toBeNull()
    expect(pageAsks()).toBe(2)
  })
})

// Try again on an app view whose page has left the relay (after about a week): the card asks the Mac for the page, waits,
// and loads the frame when the page is back. A page the relay still holds is loaded without waiting for the Mac.
describe('page back', () => {
  vi.setConfig({ testTimeout: t(90_000) })

  /** What the relay answers a check of the page: a status, or 'down' for no answer at all. */
  let relay: number | 'down' = 410
  const probe = vi.fn(async (_url: string, _init?: RequestInit) => {
    if (relay === 'down') throw new TypeError('network')
    return new Response(null, { status: relay })
  })

  beforeEach(() => {
    resetSlots()
    relay = 410
    probe.mockClear()
    vi.stubGlobal('fetch', probe)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const frame = () => document.querySelector('iframe') as HTMLIFrameElement
  const src = () => frame().getAttribute('src')
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  const tap = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await wait(0)
  }

  /** A card whose app did not start, on a client that can ask the Mac for a file. */
  async function failedCard() {
    const view = makeView()
    const asked: string[] = []
    const heard = new Map<string, Set<(f: never) => void>>()
    const base = createFakeClient()
    const client = Object.assign(Object.create(base) as typeof base, {
      fetchMedia: (id: string) => void asked.push(id),
      onFrame: (type: string, fn: (f: never) => void) => {
        const set = heard.get(type) ?? new Set()
        heard.set(type, set.add(fn))
        return () => void set.delete(fn)
      },
    })
    const hear = (type: string, f: unknown) =>
      act(() => {
        for (const fn of [...(heard.get(type) ?? [])]) fn(f as never)
      })
    const r = render(
      <ClientProvider client={client}>
        <AppViewCard view={view} />
      </ClientProvider>,
    )
    // the relay answers 410: the frame loads its error body, and no app ever says ui/initialize
    act(() => void fireEvent.load(frame()))
    await wait(10_000)
    return {
      ...r,
      view,
      asked,
      connection: (s: Parameters<typeof base.setConnection>[0]) => act(() => base.setConnection(s)),
      pinned: (devicePinned: boolean) => act(() => base.store.setState({ devicePinned })),
      ready: (id = view.page.media_id) => hear('media.ready', mkFrame('media.ready', { media_id: id })),
      refuse: (code: string, id = view.page.media_id) =>
        hear('error', { ...mkFrame('error', { code: code as 'internal', message: 'no' }), media_id: id }),
    }
  }

  describe('Try again on an app view whose page left the relay', () => {
    it('loads the app once the Mac has sent its page back, not in the tap', async () => {
      const c = await failedCard()
      await tap()
      expect(c.asked).toEqual([c.view.page.media_id])
      expect(src(), 'the page is not asked of a relay that still has none').toBe('about:blank')
      act(() => void fireEvent.load(frame()))
      expect(screen.getByTestId('app-view').dataset.state, 'the wait survives the blank frame loading').toBe('loading')
      expect(screen.getByTestId('app-loading').textContent).toMatch(/from your Mac/)
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      await wait(2_000)
      c.ready('md_01JZZZZZZZZZZZZZZZZZZZZZZZ')
      expect(src(), "another file's arrival is not this page's").toBe('about:blank')
      c.ready()
      expect(src()).toMatch(/\?r=1$/)
      expect(screen.queryByTestId('app-failed')).toBeNull()
      c.ready()
      await wait(60_000)
      expect(src(), 'loaded once, and no late failure over it').toMatch(/\?r=1$/)
      expect(screen.queryByTestId('app-failed')).toBeNull()
    })

    it('says so when the Mac does not answer, can be tapped again, and still loads a page that comes late', async () => {
      const c = await failedCard()
      await tap()
      await wait(fetchTimeoutFor(c.view.page.size))
      expect(screen.getByRole('alert').textContent).toMatch(/Your Mac didn't answer/)
      await tap()
      expect(c.asked).toHaveLength(2)
      expect(screen.queryByRole('alert')).toBeNull()
      await wait(fetchTimeoutFor(c.view.page.size))
      expect(src()).toBe('about:blank')
      c.ready()
      expect(src()).toMatch(/\?r=1$/)
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  describe('Try again on an app view whose page the relay still holds', () => {
    it('loads it without waiting for the Mac, and only once', async () => {
      relay = 200
      const c = await failedCard()
      await tap()
      expect(probe.mock.calls.map(([u, i]) => [u, i?.method])).toEqual([[`/media/${c.view.page.media_id}/app`, 'HEAD']])
      expect(src()).toMatch(/\?r=1$/)
      c.ready()
      c.refuse('internal')
      expect(src()).toMatch(/\?r=1$/)
      expect(screen.queryByTestId('app-failed')).toBeNull()
    })
  })
})
