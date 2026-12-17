import { newId } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it } from 'vitest'
import { ThreadSearchPanel } from '../../src/features/search/ThreadSearchPanel.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { pageOf } from './captured.ts'

afterEach(cleanup)
const mountOffline = (n: number) => {
  const client = createFakeClient({ macOffline: true })
  const base = pageOf('06-context', 1).messages[0]!
  const rows = Array.from({ length: n }, () => ({ ...base, id: newId('m'), text: 'orchard' }))
  client.store.setState({ messages: { [base.thread_id]: rows } })
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ThreadSearchPanel threadId={base.thread_id} threadName="General" onClose={() => {}} />
      </MemoryRouter>
    </ClientProvider>,
  )
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'orchard' } })
}

it('offline find-in-thread lets the owner reach the 51st reported match', async () => {
  mountOffline(51)
  expect(await screen.findAllByTestId('hit-row')).toHaveLength(50)
  expect(screen.getByTestId('thread-search-status').textContent).toContain('51 matches')
  fireEvent.click(screen.getByRole('button', { name: /show more/i }))
  expect(await screen.findAllByTestId('hit-row')).toHaveLength(51)
  expect(screen.queryByRole('button', { name: /show more/i })).toBeNull()
})
