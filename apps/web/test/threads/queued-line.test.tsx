// #1898: below 56rem the header folds its status text into an hourglass tooltip (#1784), so "Can't reach Claude right now" was
// seen by nobody. The thread keeps the same words as plain text under the newest message. jsdom measures no layout: these tests
// check that the words are present as text (not a title or tooltip, and no hidden class on the line or above it), not the pixels.
import { API_UNREACHABLE_LABEL } from '@talos-app/protocol'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ThreadView } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const LABEL = API_UNREACHABLE_LABEL

function open(state: 'queued' | 'working' | 'idle', label: string | undefined) {
  Element.prototype.scrollIntoView = vi.fn()
  const client = setup()
  client.store.setState((s) => ({
    ...s,
    statuses: {
      ...s.statuses,
      general: { thread_id: 'general', state, ...(label ? { label } : {}), since: new Date().toISOString() },
    },
  }))
  return render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/t/general']}>
        <Routes>
          <Route path="t/:thread" element={<ThreadView threadId="general" />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
}

// text a reader sees: not display-none by a class on the line or any ancestor, not screen-reader-only
const shown = (el: HTMLElement) => {
  for (let n: HTMLElement | null = el; n; n = n.parentElement)
    if (n.className.split(/\s+/).some((c) => c === 'hidden' || c === 'sr-only')) return false
  return true
}

describe('the queued line in the thread', () => {
  it('says why the message waits, as visible text, in a wide column', () => {
    open('queued', LABEL)
    const line = screen.getByTestId('queued-line')
    expect(line.textContent).toContain(LABEL)
    expect(screen.getByRole('status').textContent).toBe(LABEL)
    expect(shown(line)).toBe(true)
  })

  it('is plain text, not only a title or tooltip', () => {
    open('queued', LABEL)
    const line = screen.getByTestId('queued-line')
    expect(line.textContent).toContain(LABEL)
    expect(line.querySelector('[title]')).toBeNull()
    expect(line.getAttribute('title')).toBeNull()
  })

  it('is not added to a queued row that only says the agent is busy', () => {
    open('queued', 'Busy with another task')
    expect(screen.queryByTestId('queued-line')).toBeNull()
  })

  it('is not there for an idle thread, a working one, or a queued row with no words', () => {
    for (const [state, label] of [
      ['idle', undefined],
      ['working', 'Busy with another task'],
      ['queued', undefined],
      ['queued', 'Busy with another task'],
    ] as const) {
      open(state, label)
      expect(screen.queryByTestId('queued-line')).toBeNull()
      cleanup()
    }
  })
})
