// @vitest-environment jsdom
// Every mounted card asked for its own one-second interval, decided ones included. They now share the agents panel's
// visibility-aware clock (T3 shares one clock too), and the relay offset is still applied on top of it.
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useRelayNow } from '../../src/features/cards/util.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function Probe({ ms, id }: { ms: number; id: number }) {
  return <output data-testid={`p${id}`}>{useRelayNow(ms)}</output>
}

const ids = Array.from({ length: 100 }, (_, i) => i)

function mkClient(offset: number) {
  const client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://127.0.0.1:1/ws',
    isOnline: () => false,
  })
  client.store.setState({ clockOffset: offset })
  return client
}

it('100 mounted cards share one interval, and the relay offset still applies', () => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
  const spy = vi.spyOn(globalThis, 'setInterval')
  const client = mkClient(5000)
  const { getByTestId } = render(
    <ClientProvider client={client}>
      {ids.map((id) => (
        <Probe key={id} ms={1000} id={id} />
      ))}
    </ClientProvider>,
  )
  expect(spy.mock.calls.filter(([, ms]) => ms === 1000)).toHaveLength(1)
  expect(Number(getByTestId('p0').textContent)).toBe(1_005_000)
  act(() => {
    vi.advanceTimersByTime(3000)
  })
  expect(Number(getByTestId('p99').textContent)).toBe(1_008_000)
})
