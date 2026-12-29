import type { PageRefT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HTML_FRAME_TEXT } from '../../src/features/pages/HtmlFrameCard.tsx'
import { PageCard } from '../../src/features/pages/PageCard.tsx'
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

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  describe('the page card', () => {
    it("draws nothing for another thread's page: a session cannot pass one off as its own", async () => {
      relay(() => Response.json(info({ thread_id: 'work' })))
      show()
      await waitFor(() => expect(urls).toHaveLength(1))
      await act(async () => {})
      expect(screen.queryByTestId('page-card')).toBeNull()
      expect(screen.queryByRole('link')).toBeNull()
      expect(document.querySelector('iframe')).toBeNull()
    })

    it('keeps both inline and expanded pages in opaque sandbox frames', async () => {
      relay(() => Response.json(info()))
      show()
      const expand = await screen.findByRole('button', { name: HTML_FRAME_TEXT.expandLabel('Trip budget (final)') })
      const inline = screen.getByTestId('page-card').querySelector('iframe')
      expect(inline?.getAttribute('src')).toBe(`/p/${ID}/frame`)
      expect(inline?.getAttribute('sandbox')).toBe('allow-scripts')
      fireEvent.click(expand)
      const dialog = screen.getByRole('dialog', { name: 'Trip budget (final)' })
      const frame = dialog.querySelector('iframe') as HTMLIFrameElement
      expect(frame.getAttribute('src')).toBe(`/p/${ID}/frame`)
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    })
  })
})
