// The status word beside a thread's title must not say Idle while this device cannot reach the server (#1766): the agent
// may be busy, and the screen cannot tell. It uses the same shown state as the banner (lib/linkShown.ts).
import { act, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StatusWord } from '../../src/features/threads/StatusPill.tsx'
import { RELAY_DOWN_GRACE_MS, resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => {
  resetLinkShownForTests()
  setLinkGraceForTests(null)
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => {
  vi.useRealTimers()
  setLinkGraceForTests(0)
})

describe('the thread status while the relay is away', () => {
  it('says Not connected, not Idle, once the drop is shown; Idle again after a stable reconnect', () => {
    const client = setup({})
    renderWith(<StatusWord state="idle" pill />, client, '/t/general', '/t/:thread')
    act(() => client.store.setState((s) => ({ ...s, connection: 'online' })))
    expect(screen.getByTestId('status-word').textContent).toBe('Idle')
    act(() => client.store.setState((s) => ({ ...s, connection: 'unreachable' })))
    act(() => {
      vi.advanceTimersByTime(RELAY_DOWN_GRACE_MS + 1_000)
    })
    expect(screen.getByTestId('status-word').textContent).toBe('Not connected')
    act(() => client.store.setState((s) => ({ ...s, connection: 'online' })))
    act(() => {
      vi.advanceTimersByTime(4_000)
    })
    expect(screen.getByTestId('status-word').textContent).toBe('Idle')
  })

  it('a busy thread keeps its own word', () => {
    const client = setup({})
    act(() => client.store.setState((s) => ({ ...s, connection: 'unreachable' })))
    renderWith(<StatusWord state="working" />, client, '/t/general', '/t/:thread')
    act(() => {
      vi.advanceTimersByTime(RELAY_DOWN_GRACE_MS + 1_000)
    })
    expect(screen.getByTestId('status-word').textContent).toBe('Working…')
  })
})
