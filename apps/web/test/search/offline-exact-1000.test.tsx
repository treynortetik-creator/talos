import { newId } from '@talos-app/protocol'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { ThreadSearchPanel } from '../../src/features/search/ThreadSearchPanel.tsx'
import { ThreadSearchResults } from '../../src/features/threads/ThreadSearch.tsx'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith } from '../cards/helpers.tsx'
import { pageOf } from './captured.ts'

afterEach(cleanup)

function offlineClient(n: number) {
  const client = createFakeClient({ macOffline: true })
  const base = pageOf('06-context', 1).messages[0]!
  const rows = Array.from({ length: n }, (_, i) => ({
    ...base,
    id: newId('m'),
    thread_id: 'general',
    seq: i + 1,
    text: `orchard note ${i}`,
  }))
  client.store.setState({ messages: { general: rows } })
  return client
}

it('offline find-in-thread gives the exact count for exactly 1,000 cached matches', async () => {
  renderWith(<ThreadSearchPanel threadId="general" threadName="General" onClose={() => {}} />, offlineClient(1000))
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'orchard' } })
  await screen.findAllByTestId('hit-row')
  expect(screen.getByTestId('thread-search-status').textContent).toMatch(/^1,?000 matches/)
})

it('offline thread-list search gives the exact count for exactly 1,000 cached matches', async () => {
  renderWith(<ThreadSearchResults query="orchard" onPick={() => {}} />, offlineClient(1000))
  await screen.findAllByRole('button')
  await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/^1,?000 results/))
})
