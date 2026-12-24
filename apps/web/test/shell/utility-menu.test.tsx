// @vitest-environment jsdom
// The sidebar's utility menu: Schedules, Nyx, Thread files, Terminal, Report a bug and Settings live in one menu that
// folds into the Settings row. It opens on a mouse hover, on keyboard focus and on a touch tap; it closes on mouse-leave
// (after a short grace), Escape and a pick; the arrow keys walk it; and the folded row keeps a dot for Schedules. Inbox
// is not in it: it stands with the threads.
import { cleanup, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'
import { health, snap } from '../schedules/variants.ts'

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers({ shouldAdvanceTime: false })
  // Testing Library only advances fake timers for an async helper when it sees a `jest` global
  ;(globalThis as { jest?: unknown }).jest = { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) }
})
afterEach(() => {
  cleanup()
  delete (globalThis as { jest?: unknown }).jest
  vi.useRealTimers()
})

const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
const trigger = () => screen.getByRole('button', { name: /^Settings/ })
const menu = () => screen.queryByRole('menu')
const names = () =>
  within(screen.getByRole('menu'))
    .getAllByRole('menuitem')
    .map((i) => i.textContent?.replace(/\d+ unread/, '').trim())
const where = () => screen.getByTestId('location').textContent

function render(over: { inboxUnread?: number; stuck?: boolean; route?: string; extra?: React.ReactNode } = {}) {
  const client = setup()
  client.store.setState((s) => ({
    ...s,
    unread: { ...s.unread, inbox: over.inboxUnread ?? 0 },
    ...(over.stuck ? { schedules: { ...s.schedules, snapshot: snap({ health: health({ state: 'stuck' }) }) } } : {}),
  }))
  return renderWith(
    <>
      <Sidebar />
      {over.extra}
    </>,
    client,
    over.route ?? '/t/general',
  )
}

describe('the folded utility group', () => {
  it('opens on a mouse hover with every utility as a menu item, Settings last', async () => {
    render()
    await user().hover(trigger())
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    expect(menu()).not.toBeNull()
    expect(names().slice(0, 2)).toEqual(['Schedules', 'Nyx'])
    expect(names()).not.toContain('Inbox')
    expect(names().at(-1)).toBe('Settings')
    expect(names()).toContain('Report a bug')
  })

  it('opens when keyboard focus reaches the row, and Escape closes it and puts focus back on the row', async () => {
    const u = user()
    render()
    trigger().focus()
    await u.keyboard('{ArrowDown}')
    expect(menu()).not.toBeNull()
    expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[0])
    await u.keyboard('{Escape}')
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(trigger())
    // focus returning to the row must not open it again
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
  })

  it('a pick navigates and closes the menu', async () => {
    const u = user()
    render()
    await u.hover(trigger())
    await u.click(screen.getByRole('menuitem', { name: /^Schedules/ }))
    expect(where()).toBe('/schedules')
    expect(menu()).toBeNull()
  })

  it('a touch tap opens the menu and does not go to Settings; a second tap closes it', async () => {
    const u = user()
    render()
    await u.pointer({ keys: '[TouchA]', target: trigger() })
    expect(menu()).not.toBeNull()
    expect(where()).toBe('/t/general')
    await u.pointer({ keys: '[TouchA]', target: trigger() })
    expect(menu()).toBeNull()
    expect(where()).toBe('/t/general')
  })
})

describe('the dot on the folded row', () => {
  it('names Schedules when the scheduler needs a look, with or without unread in Inbox', () => {
    render({ stuck: true })
    expect(within(trigger()).getByRole('img', { name: 'Schedules need you' })).toBeTruthy()
    cleanup()
    render({ stuck: true, inboxUnread: 1 })
    expect(within(trigger()).getByRole('img', { name: 'Schedules need you' })).toBeTruthy()
  })
})
