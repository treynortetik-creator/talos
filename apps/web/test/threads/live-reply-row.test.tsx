// The reply as it is being written, in the timeline's footer (#1720): drawn like a finished agent message with none of its buttons, grown in
// place, above the working line, dropped after 20 s of silence, and not announced as a live region.
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LIVE_REPLY_STALE_MS, useLiveReply } from '../../src/features/threads/liveReply.ts'
import { ThreadFooter } from '../../src/features/threads/ThreadFooter.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})
beforeEach(() => useLiveReply.getState().clear())

const mount = () => {
  const c = setup()
  c.store.setState((s) => ({
    ...s,
    statuses: { general: { thread_id: 'general', state: 'working', since: new Date().toISOString() } },
  }))
  return render(
    <MemoryRouter>
      <ClientProvider client={c}>
        <ThreadFooter threadId="general" />
      </ClientProvider>
    </MemoryRouter>,
  )
}
const put = (text: string, key = 'toolu_1') => act(() => useLiveReply.getState().set('general', key, text, Date.now()))

describe('the live reply row', () => {
  it('shows nothing until a reply is being written; then the text grows in place, above the working line, with no buttons', () => {
    mount()
    expect(screen.queryByTestId('live-reply')).toBeNull()
    put('First paragraph.\n\nSecond')
    const row = screen.getByTestId('live-reply')
    expect(row.textContent).toContain('First paragraph.')
    expect(row.textContent).toContain('Second')
    put('First paragraph.\n\nSecond paragraph, longer.')
    expect(screen.getAllByTestId('live-reply')).toHaveLength(1) // the same row, grown
    expect(row.textContent).toContain('Second paragraph, longer.')
    expect(row.querySelector('button')).toBeNull() // no Copy, Share, Run or Listen while it is written
    expect(row.closest('[aria-live]')).toBeNull() // not a live region
    expect(row.querySelector('[aria-live]')).toBeNull()
    const line = screen.getByTestId('stop-line')
    expect(row.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy() // the working line is below
  })

  it('text is data: markup in it is not drawn, and a link in it is not opened', () => {
    mount()
    put('<img src=x onerror=alert(1)> and [a link](https://example.com/)')
    const text = screen.getByTestId('live-reply-text')
    expect(text.querySelector('img')).toBeNull()
    const link = text.querySelector('a')
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    link?.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
  })

  it('is dropped after 20 s without an update, and an update keeps it', () => {
    vi.useFakeTimers()
    mount()
    put('Half')
    act(() => void vi.advanceTimersByTime(LIVE_REPLY_STALE_MS - 1))
    expect(screen.getByTestId('live-reply')).toBeTruthy()
    put('Half more') // an update: the 20 s start over
    act(() => void vi.advanceTimersByTime(LIVE_REPLY_STALE_MS - 1))
    expect(screen.getByTestId('live-reply')).toBeTruthy()
    act(() => void vi.advanceTimersByTime(2))
    expect(screen.queryByTestId('live-reply')).toBeNull()
  })
})
