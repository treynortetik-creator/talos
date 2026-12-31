// WP-V2 web: the search screen, hit rows, the offline fallback and the context view, driven by the frames the REAL bridge
// captured (packages/testkit/fixtures/captured/search). `replay.ts` runs the real createSocketSearch over those frames.

import type { MessageT } from '@talos-app/protocol'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { resetComposer } from '../../src/features/composer/composerStore.ts'
import { ContextView } from '../../src/features/search/ContextView.tsx'
import { searchCached } from '../../src/features/search/logic.ts'
import { SearchScreen } from '../../src/features/search/SearchScreen.tsx'
import { resetSearchEntries } from '../../src/features/search/searchEntry.ts'
import { NoAnswerError, NotSentError } from '../../src/lib/client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { pageOf } from './captured.ts'
import { replayClient } from './replay.ts'

afterEach(() => {
  localStorage.clear()
  resetComposer()
  resetSearchEntries()
})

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
    const hits = searchCached(msgs, 'CAFE', f)
    expect(hits.map((h) => h.message_id)).toEqual(['m2', 'm1'])
    expect(hits[0]?.snippet.slice(...(hits[0].marks[0] as [number, number]))).toBe('cafe')
    expect(searchCached(msgs, 'cafe closed', f)).toHaveLength(1)
  })
})

describe('search screen on the captured frames', () => {
  it.each([new NotSentError('internal', "You're offline."), new NoAnswerError('internal', 'Connection lost')])(
    'searches this device when the socket reports $message despite Mac presence',
    async (socketError) => {
      const client = Object.assign(setup(), { search: replayClient(socketError) })
      await client.sendMessage({ threadId: 'general', text: 'Pick up the release balloons' })
      expect(client.store.getState().presence.bridge_online).toBe(true)
      renderWith(<SearchScreen />, client, '/search')
      const box = screen.getByRole('searchbox')
      fireEvent.change(box, { target: { value: 'balloons' } })
      expect(screen.getByText('balloons', { selector: 'mark' })).toBeTruthy()
      fireEvent.keyDown(box, { key: 'Enter' })
      await screen.findByText(/You're offline. Showing matches/)
    },
  )
})

describe('context view on the captured pages', () => {
  it('opens around the anchor, highlights it, pages Older and Newer, and leaves the live timeline alone', async () => {
    const page = pageOf('06-context', 1)
    const anchor = page.messages.find((m) => m.id === page.anchor_id)!
    const client = Object.assign(setup(), { search: replayClient() })
    client.store.setState({ messages: { general: [{ ...anchor, text: 'Saved copy' }] } })
    const before = JSON.stringify(client.store.getState().messages)
    renderWith(<ContextView threadId="general" messageId={anchor.id} />, client)
    const list = screen.getByTestId('context-list')
    const row = within(list).getByText('Saved copy').closest('[data-anchor]')
    expect(row?.hasAttribute('inert')).toBe(true)
    expect(screen.queryByText('Reply in thread')).toBeNull()
    expect((await within(list).findByText('The needle is in this message.')).closest('[data-anchor]')).toBe(row)
    expect(row?.hasAttribute('inert')).toBe(false)
    expect(screen.getByText('Reply in thread')).toBeTruthy()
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
