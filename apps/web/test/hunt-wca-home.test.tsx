// @vitest-environment jsdom
import { screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useAwaitingOwner } from '../src/features/cards/useAwaitingOwner.ts'
import { HomeScreen } from '../src/features/home/HomeScreen.tsx'
import { makeCard, renderWith, setup } from './cards/helpers.tsx'

afterEach(() => vi.useRealTimers())
const NOW = Date.parse('2026-10-28T16:00:00.000Z')
function Badge() {
  return <output data-testid="badge">{useAwaitingOwner().length}</output>
}

it('Home and the badge agree on a card the relay clock says has expired', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  // the relay's clock is 10 minutes ahead of this phone; the card ran out 5 minutes ago on the relay's clock
  const card = makeCard({ title: 'Relay-expired card', expires_at: new Date(NOW + 5 * 60_000).toISOString() })
  const client = setup({ cards: [card] })
  client.store.setState({ clockOffset: 10 * 60_000 })
  renderWith(
    <>
      <Badge />
      <HomeScreen />
    </>,
    client,
  )
  expect(screen.getByTestId('badge').textContent).toBe('0')
  expect(screen.queryByText('Relay-expired card')).toBeNull()
})
