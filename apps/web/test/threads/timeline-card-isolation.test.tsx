// #1738: a card change in thread B must not re-render a timeline that reads thread A.
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { useTimelineRows } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(cleanup)

let renders = 0
function Probe() {
  useTimelineRows('general')
  renders++
  return null
}

it('does not re-render a thread timeline when a card in another thread changes', () => {
  const client = createFakeClient()
  const base = client.store.getState().cards[0]!
  renders = 0
  render(
    <ClientProvider client={client}>
      <Probe />
    </ClientProvider>,
  )
  const before = renders
  act(() =>
    client.store.setState((s) => ({
      cards: [...s.cards, { ...base, id: 'c_other_thread_1', thread_id: 'elsewhere' }],
    })),
  )
  act(() =>
    client.store.setState((s) => ({
      cards: [...s.cards, { ...base, id: 'c_other_thread_2', thread_id: 'elsewhere' }],
    })),
  )
  expect(renders).toBe(before)
  act(() =>
    client.store.setState((s) => ({ cards: [...s.cards, { ...base, id: 'c_same_thread', thread_id: 'general' }] })),
  )
  expect(renders).toBeGreaterThan(before)
})
