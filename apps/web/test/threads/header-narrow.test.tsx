// #1784: at a 1024-pt window the header gave the thread name one letter ("G...") and the busy chip "Bu...". The name keeps
// a floor of a few words, and the status line folds to an icon (full text as its accessible name and tooltip) in a short
// column. jsdom measures no layout: these tests pin the classes and the structure, not the pixels (the real fit is a
// browser matter).
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ThreadView } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

function open() {
  Element.prototype.scrollIntoView = vi.fn()
  const client = setup()
  client.store.setState((s) => ({
    ...s,
    statuses: {
      ...s.statuses,
      general: {
        thread_id: 'general',
        state: 'queued',
        label: 'Busy with another task',
        since: new Date().toISOString(),
      },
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

describe('the wide thread header under a busy status', () => {
  it('the thread name has a floor of a few words, not two letters', () => {
    open()
    const h1 = document.querySelector('[data-look-title]') as HTMLElement
    expect(h1.className).toMatch(/min-w-\[1\dch\]/)
    expect(h1.className).not.toContain('min-w-[2em]')
  })

  it('the busy text folds to an icon whose accessible name and tooltip are the full text', () => {
    open()
    const icon = screen.getByTestId('header-status-icon')
    expect(icon.getAttribute('role')).toBe('img')
    expect(icon.getAttribute('aria-label')).toBe('Busy with another task')
    expect(icon.getAttribute('title')).toBe('Busy with another task')
    expect(icon.className).toContain('@min-[56rem]:hidden')
    const text = screen.getByTestId('header-status-label')
    expect(text.textContent).toBe('Busy with another task')
    expect(text.className).toContain('hidden')
    expect(text.className).toContain('@min-[56rem]:block')
    expect(text.className).toContain('min-w-0')
  })
})
