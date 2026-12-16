// Text size Largest at phone width (#1750). jsdom has no layout, so these pin the structure the fix relies on: the tip card
// lives inside the scrolling list, tab labels are single-line, and the unread badge sits beside the icon, not on it.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BottomBar } from '../../src/features/threads/Nav.tsx'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setTextSize } from '../../src/lib/theme.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => {
  localStorage.clear()
  setTextSize('largest')
})
afterEach(() => {
  cleanup()
  setTextSize('default')
})

describe('Threads tip card at Largest text', () => {
  it('scrolls with the list: it sits inside the scroll region, not above it', () => {
    renderWith(<ThreadList />, setup(), '/threads')
    const region = screen.getByRole('region', { name: 'Thread list' })
    expect(within(region).getByTestId('threads-explainer')).toBeTruthy()
    expect(region.className).toContain('overflow-y-auto')
  })
  it('its dismiss button still removes it', () => {
    renderWith(<ThreadList />, setup(), '/threads')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss explanation' }))
    expect(screen.queryByTestId('threads-explainer')).toBeNull()
  })
})

describe('Bottom tab bar at Largest text', () => {
  const bar = () => {
    const client = setup()
    client.store.setState((s) => ({ ...s, unread: { general: 4 } }))
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <BottomBar />
        </MemoryRouter>
      </ClientProvider>,
    )
    return screen.getByRole('navigation', { name: 'Main' })
  }
  it('every label is one line (no wrap, truncates) and keeps its text for screen readers', () => {
    const nav = bar()
    for (const name of ['Threads', 'Needs you', 'Schedules', 'Settings', 'Report a bug']) {
      const label = within(nav).getByText(name)
      expect(label.className, name).toContain('whitespace-nowrap')
      expect(label.className, name).toContain('truncate')
    }
  })
  it('the unread badge starts at the icon edge instead of overlapping it', () => {
    const badge = within(bar()).getByTestId('threads-tab-count')
    expect(badge.className).toContain('left-full')
    expect(badge.className).not.toContain('left-[calc(100%-')
    expect(badge.getAttribute('aria-label')).toBe('4 unread')
  })
})
