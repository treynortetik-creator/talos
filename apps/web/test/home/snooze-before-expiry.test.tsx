// Home "Snooze" on a card ends in time to answer it: after an hour, or 5 minutes before the card expires if that is sooner.
import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'

const MIN = 60_000
beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-28T16:00:00.000Z'))
})
afterEach(() => vi.useRealTimers())

// 24 h: control. 60 min: RULE_CARD_EXPIRY_MS (apps/bridge/src/action-rule-asks.ts). 10 min: APP_CARD_EXPIRY_MS (packages/protocol/src/apps.ts).
it.each([
  ['24 h (control)', 24 * 60],
  ['60 min (action rule card)', 60],
  ['10 min (app card)', 10],
])('a snoozed card that lives %s is back under Needs you before it expires', (_n, life) => {
  const t0 = Date.now()
  const card = makeCard({
    title: 'Run the deploy',
    created_at: new Date(t0).toISOString(),
    expires_at: new Date(t0 + life * MIN).toISOString(),
  })
  renderWith(<HomeScreen />, setup({ cards: [card] }))
  const listed = () => document.querySelector(`[data-group="needs_you"] [data-row-id="${card.id}"]`) !== null
  act(() => void vi.advanceTimersByTime(MIN)) // he sees it a minute later
  expect(listed()).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'More actions for Run the deploy' }))
  fireEvent.click(screen.getByRole('button', { name: 'Snooze' }))
  fireEvent.click(screen.getByRole('button', { name: /^(In an hour|Shortly before it runs out)/ }))
  expect(listed()).toBe(false)
  let back = false
  while (Date.now() < t0 + Math.min(life, 90) * MIN && !back) {
    act(() => void vi.advanceTimersByTime(MIN))
    back = listed()
  }
  expect(back).toBe(true)
})

const NOW = Date.parse('2026-10-28T16:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'More actions for Run the deploy' }))
const snoozeButton = () => screen.queryByRole('button', { name: 'Snooze' })
const listed = (id: string) => document.querySelector(`[data-group="needs_you"] [data-row-id="${id}"]`) !== null

it('a device whose clock is behind still gets the snoozed card back before the relay expires it', () => {
  const card = makeCard({ title: 'Run the deploy', expires_at: iso(NOW + 50 * MIN) })
  const client = setup({ cards: [card] })
  client.store.setState((s) => ({ ...s, clockOffset: 20 * MIN }))
  renderWith(<HomeScreen />, client)
  openMenu()
  fireEvent.click(screen.getByRole('button', { name: 'Snooze' }))
  fireEvent.click(screen.getByRole('button', { name: /^(In an hour|Shortly before it runs out)/ }))
  act(() => void vi.advanceTimersByTime(24 * MIN))
  expect(listed(card.id)).toBe(false)
  act(() => void vi.advanceTimersByTime(2 * MIN))
  expect(listed(card.id)).toBe(true)
})

it('a snooze from a device whose clock is ahead never hides a card in its last 5 minutes', () => {
  const card = makeCard({ title: 'Run the deploy', expires_at: iso(NOW + 20 * MIN) })
  localStorage.setItem('talos.home.snoozed', JSON.stringify({ [card.id]: NOW + 21 * MIN }))
  renderWith(<HomeScreen />, setup({ cards: [card] }))
  act(() => void vi.advanceTimersByTime(14 * MIN))
  expect(listed(card.id)).toBe(false)
  act(() => void vi.advanceTimersByTime(2 * MIN))
  expect(listed(card.id)).toBe(true)
})

it('offers no Snooze on a card about to expire, and takes it away when time runs short with the menu open', () => {
  const card = makeCard({ title: 'Run the deploy', expires_at: iso(NOW + 8 * MIN) })
  renderWith(<HomeScreen />, setup({ cards: [card] }))
  openMenu()
  expect(snoozeButton()).not.toBeNull()
  act(() => void vi.advanceTimersByTime(3 * MIN))
  expect(snoozeButton()).toBeNull()
  expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
  // still listed: it needs an answer now
  expect(document.querySelector(`[data-group="needs_you"] [data-row-id="${card.id}"]`)).not.toBeNull()
})
