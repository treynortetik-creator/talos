import { screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { useAwaitingOwner } from '../../src/features/cards/useAwaitingOwner.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

function Count() {
  return <output data-testid="needs-you">{useAwaitingOwner().length}</output>
}

it.each([
  { skew: 10, remaining: 5, live: true },
  { skew: -10, remaining: -5, live: false },
])('the button and badge use relay time when the phone is off by $skew minutes', ({ skew, remaining, live }) => {
  const clockOffset = -skew * 60_000
  const relayNow = Date.now() + clockOffset
  const card = makeCard({
    created_at: new Date(relayNow - 3_600_000).toISOString(),
    expires_at: new Date(relayNow + remaining * 60_000).toISOString(),
  })
  const client = setup({ cards: [card] })
  client.store.setState((s) => ({ ...s, clockOffset }))
  renderWith(
    <>
      <LiveCard id={card.id} />
      <Count />
    </>,
    client,
  )
  expect(Boolean(screen.queryByRole('button', { name: /^Send/ }))).toBe(live)
  expect(screen.getByTestId('needs-you').textContent).toBe(live ? '1' : '0')
})
