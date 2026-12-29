// WP-V2 web: the search screen, hit rows, the offline fallback and the context view, driven by the frames the REAL bridge
// captured (packages/testkit/fixtures/captured/search). `replay.ts` runs the real createSocketSearch over those frames.

import type { MessageT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetComposer } from '../../src/features/composer/composerStore.ts'
import { ContextView } from '../../src/features/search/ContextView.tsx'
import { searchCached } from '../../src/features/search/logic.ts'
import { SearchScreen } from '../../src/features/search/SearchScreen.tsx'
import { resetSearchEntries } from '../../src/features/search/searchEntry.ts'
import {
  ClientProvider,
  NoAnswerError,
  NotSentError,
  type TalosClient,
  type TalosClientError,
} from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { pageOf } from './captured.ts'
import { replayClient } from './replay.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
  resetComposer()
  resetSearchEntries()
})

function mountSearch(socketError: TalosClientError) {
  const client = Object.assign(createFakeClient(), { search: replayClient(socketError) })
  renderSearch(client)
  return client
}

function renderSearch(client: TalosClient) {
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/search']}>
        <Routes>
          <Route path="search" element={<SearchScreen />} />
          <Route path="t/:thread" element={<ContextOrThread />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
}
function ContextOrThread() {
  const l = useLocation()
  const m = new URLSearchParams(l.search).get('m')
  const thread = l.pathname.split('/')[2] ?? ''
  return m ? <ContextView threadId={thread} messageId={m} /> : <p data-testid="live">live timeline</p>
}

const type = async (text: string) => {
  const box = await screen.findByRole('searchbox', { name: 'Search messages' })
  await userEvent.type(box, text)
}

describe('logic', () => {
  it('searchCached folds case and accents, needs every word, and newest first', () => {
    const mk = (id: string, text: string, at: string): MessageT => ({
      id,
      thread_id: 'general',
      author: 'owner',
      kind: 'text',
      text,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: at,
    })
    const msgs = {
      general: [
        mk('m1', 'Café menu', '2026-10-01T10:00:00.000Z'),
        mk('m2', 'the cafe is closed', '2026-10-02T10:00:00.000Z'),
        mk('m3', 'nothing', '2026-10-03T10:00:00.000Z'),
      ],
    }
    const f = { thread_ids: [], from: 'any' as const, has_file: null, after: null, before: null }
    const hits = searchCached(msgs, 'CAFE', f, 'relevance')
    expect(hits.map((h) => h.message_id)).toEqual(['m2', 'm1'])
    expect(hits[0]?.snippet.slice(...(hits[0].marks[0] as [number, number]))).toBe('cafe')
    expect(searchCached(msgs, 'cafe closed', f, 'relevance')).toHaveLength(1)
  })
})

describe('search screen on the captured frames', () => {
  it.each([new NotSentError('internal', "You're offline."), new NoAnswerError('internal', 'Connection lost')])(
    'searches this device when the socket reports $message despite Mac presence',
    async (socketError) => {
      const client = mountSearch(socketError)
      await client.sendMessage({ threadId: 'general', text: 'Pick up the release balloons' })
      expect(client.store.getState().presence.bridge_online).toBe(true)
      await type('balloons')
      const results = within(await screen.findByTestId('search-results'))
      expect((await results.findAllByText('balloons', { selector: 'mark' })).length).toBeGreaterThan(0)
    },
  )
})

describe('context view on the captured pages', () => {
  function mountContext(thread: string, id: string, threadRoute = <ContextOrThread />) {
    const replay = replayClient()
    const client = Object.assign(createFakeClient(), { search: replay })
    const before = JSON.stringify(client.store.getState().messages)
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[`/t/${thread}?m=${id}`]}>
          <Routes>
            <Route path="t/:thread" element={threadRoute} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    return { client, before }
  }

  it('opens around the anchor, highlights it, pages Older and Newer, and leaves the live timeline alone', async () => {
    const anchor = (pageOf('06-context', 1).anchor_id ?? '') as string
    expect(anchor).toMatch(/^m_/)
    const { client, before } = mountContext('general', anchor)
    const list = await screen.findByTestId('context-list', undefined, { timeout: 3000 })
    await waitFor(() => expect(within(list).getByText('The needle is in this message.')).toBeTruthy())
    const shown = () => list.querySelectorAll('[id^="ctx-"]').length
    const n0 = shown()
    await userEvent.click(screen.getByRole('button', { name: 'Older' }))
    await waitFor(() => expect(shown()).toBeGreaterThan(n0))
    const older = shown()
    await userEvent.click(screen.getByRole('button', { name: 'Newer' }))
    await waitFor(() => expect(shown()).toBeGreaterThan(older))
    // none of it went into the live store
    expect(JSON.stringify(client.store.getState().messages)).toBe(before)
    expect(screen.queryByRole('textbox')).toBeNull() // no composer
  })
})
