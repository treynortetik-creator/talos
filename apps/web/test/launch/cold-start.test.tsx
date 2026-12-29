import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { COVER_MAX_MS, useLaunchCover } from '../../src/features/launch/useLaunchCover.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(() => {
  vi.useRealTimers()
})

it('uncovers the app even when the first connection never finishes', () => {
  vi.useFakeTimers()
  const client = createFakeClient()
  client.store.setState({ connection: 'connecting', readySeq: undefined, threads: [] })
  const { result } = renderHook(() => useLaunchCover('/t/general', false), {
    wrapper: ({ children }) => <ClientProvider client={client}>{children}</ClientProvider>,
  })
  act(() => result.current.onDrawn())
  expect(result.current.waiting).toBe(true)
  act(() => {
    vi.advanceTimersByTime(COVER_MAX_MS)
  })
  expect(result.current.covered).toBe(false)
})
