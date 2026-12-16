// @vitest-environment jsdom
// The sidebar's utility menu: Inbox, Schedules, Nyx, Thread files, Terminal, Report a bug and Settings live in one menu that
// folds into the Settings row. It opens on a mouse hover, on keyboard focus and on a touch tap; it closes on mouse-leave
// (after a short grace), Escape and a pick; the arrow keys walk it; and the folded row keeps a dot for Inbox and Schedules.
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as bugReport from '../../src/features/bugreport/store.ts'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { UTILITY_GRACE_MS } from '../../src/features/threads/utilityGrace.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { health, snap } from '../schedules/variants.ts'

// past any hover grace the menu may use
const PAST_GRACE = 1000
const pastGrace = () => act(() => void vi.advanceTimersByTime(PAST_GRACE))
const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms))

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
  it('is one Settings menu button, closed, and the thread list no longer holds Inbox or Schedules', () => {
    render()
    expect(trigger().getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    expect(menu()).toBeNull()
    const list = screen.getByRole('navigation', { name: 'Primary' })
    expect(within(list).queryByRole('link', { name: /Inbox/ })).toBeNull()
    expect(within(list).queryByRole('link', { name: /Schedules/ })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Nyx' })).toBeNull()
  })

  it('opens on a mouse hover with every utility as a menu item, Settings last', async () => {
    render()
    await user().hover(trigger())
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    expect(menu()).not.toBeNull()
    expect(names().slice(0, 3)).toEqual(['Inbox', 'Schedules', 'Nyx'])
    expect(names().at(-1)).toBe('Settings')
    expect(names()).toContain('Report a bug')
  })

  it('closes after the grace when the pointer leaves, but not when it moves into the menu', async () => {
    const u = user()
    render()
    await u.hover(trigger())
    await u.hover(screen.getByRole('menuitem', { name: 'Nyx' }))
    await pastGrace()
    expect(menu()).not.toBeNull()
    await u.unhover(screen.getByRole('menuitem', { name: 'Nyx' }))
    // still inside the grace: a pointer that wobbles out and back keeps it
    await u.hover(screen.getByRole('menuitem', { name: 'Nyx' }))
    await pastGrace()
    expect(menu()).not.toBeNull()
    await u.unhover(screen.getByRole('menuitem', { name: 'Nyx' }))
    await pastGrace()
    expect(menu()).toBeNull()
  })

  it('after a pick, a pointer coming onto the row from the parent of the menu opens the menu again', async () => {
    const u = user()
    render()
    await u.hover(trigger())
    const item = screen.getByRole('menuitem', { name: /^Schedules/ })
    await u.hover(item)
    await u.click(item)
    expect(menu()).toBeNull()
    // the browser takes the pointer to be over the menu's parent once the menu is gone: the next move onto the row is "over" it
    // coming from that parent, which was never left, and then a move (React drops an over event that comes from inside its tree)
    const mouse = (type: string, extra: object = {}) => {
      const e = new MouseEvent(type, { bubbles: true, ...extra })
      Object.defineProperty(e, 'pointerType', { value: 'mouse' })
      return e
    }
    act(() => {
      trigger().dispatchEvent(mouse('pointerover', { relatedTarget: trigger().parentElement }))
      trigger().dispatchEvent(mouse('pointermove'))
    })
    expect(menu()).not.toBeNull()
  })

  it('stays for exactly the grace after the pointer leaves: open one tick before it, closed on it', async () => {
    const u = user()
    render()
    await u.hover(trigger())
    await u.unhover(trigger())
    await advance(UTILITY_GRACE_MS - 1)
    expect(menu()).not.toBeNull()
    await advance(1)
    expect(menu()).toBeNull()
  })

  it('a tap outside closes the menu even when focus stays put', async () => {
    const u = user()
    render()
    await u.pointer({ keys: '[TouchA]', target: trigger() })
    expect(menu()).not.toBeNull()
    const focus = document.activeElement

    // Dispatch only pointerdown so jsdom does not perform a focus change that could also close it.
    fireEvent.pointerDown(screen.getByRole('navigation', { name: 'Primary' }), { pointerType: 'touch' })
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(focus)
  })

  it('clears its hover grace timeout on unmount', async () => {
    const u = user()
    const { unmount } = render()
    const setTimer = vi.spyOn(globalThis, 'setTimeout')
    const clearTimer = vi.spyOn(globalThis, 'clearTimeout')
    try {
      await u.hover(trigger())
      await u.unhover(trigger())
      const at = setTimer.mock.calls.findLastIndex(([, ms]) => ms === UTILITY_GRACE_MS)
      const grace = setTimer.mock.results[at]?.value
      expect(grace).toBeDefined()
      clearTimer.mockClear()

      unmount()
      expect(clearTimer).toHaveBeenCalledWith(grace)
    } finally {
      setTimer.mockRestore()
      clearTimer.mockRestore()
    }
  })

  it('does not leave pending focus for the next hover if a key-open is dismissed before it draws', async () => {
    const u = user()
    render({ extra: <input aria-label="Composer" /> })
    const composer = screen.getByLabelText('Composer')
    await u.click(document.body)
    act(() => trigger().focus())
    expect(menu()).toBeNull()

    const button = trigger()
    act(() => {
      fireEvent.keyDown(button, { key: 'ArrowDown' })
      composer.focus()
    })
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(composer)

    await u.hover(button)
    expect(menu()).not.toBeNull()
    expect(document.activeElement).toBe(composer)
  })

  it('closes when Tab takes focus out of the group', async () => {
    const u = user()
    render()
    fireEvent.keyDown(trigger(), { key: 'ArrowDown' })
    expect(menu()).not.toBeNull()
    await u.tab()
    expect(menu()).toBeNull()
  })

  it('closes when focus goes elsewhere even though focus was never inside the group (a hover opened it)', async () => {
    const u = user()
    render({ extra: <button type="button">Elsewhere</button> })
    await u.hover(trigger())
    expect(menu()).not.toBeNull()
    expect(screen.getByRole('menu').contains(document.activeElement)).toBe(false)
    expect(trigger()).not.toBe(document.activeElement)
    act(() => screen.getByRole('button', { name: 'Elsewhere' }).focus())
    expect(menu()).toBeNull()
  })

  it('focus that a pointer put on the row is not keyboard focus and opens nothing', async () => {
    const u = user()
    render()
    await u.click(document.body) // a pointer was the last input, so a script focus is not focus-visible
    act(() => trigger().focus())
    expect(menu()).toBeNull()
  })

  it('a later hover does not pull focus out of a box the owner is typing in', async () => {
    const u = user()
    render({ extra: <input aria-label="Composer" /> })
    fireEvent.keyDown(trigger(), { key: 'ArrowUp' }) // key-opened, focus inside
    trigger().focus()
    fireEvent.keyDown(trigger(), { key: 'Enter' })
    fireEvent.click(trigger()) // Enter on an open row steps in
    expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[0])
    await u.keyboard('{Escape}')
    expect(menu()).toBeNull()
    await u.click(screen.getByLabelText('Composer'))
    await u.keyboard('hello')
    await u.hover(trigger())
    expect(menu()).not.toBeNull()
    expect(document.activeElement).toBe(screen.getByLabelText('Composer'))
    await u.unhover(trigger())
    await pastGrace()
    expect(document.activeElement).toBe(screen.getByLabelText('Composer'))
  })

  it('a pointer click after leaving the row during Space does not step into the menu', async () => {
    const u = user()
    render({ extra: <input aria-label="Composer" /> })
    act(() => trigger().focus())
    fireEvent.keyDown(trigger(), { key: ' ' })
    await u.click(screen.getByLabelText('Composer'))
    fireEvent.keyUp(screen.getByLabelText('Composer'), { key: ' ' })

    await u.click(trigger())
    expect(document.activeElement).toBe(trigger())
  })

  it('a mouse click while Space is held does not step into the menu', () => {
    render()
    act(() => trigger().focus())
    fireEvent.keyDown(trigger(), { key: ' ' })
    fireEvent.click(trigger(), { detail: 1 })
    expect(document.activeElement).toBe(trigger())
  })

  it('a later assistive activation after leaving during Space does not step into the menu', async () => {
    const u = user()
    render({ extra: <input aria-label="Composer" /> })
    act(() => trigger().focus())
    fireEvent.keyDown(trigger(), { key: ' ' })
    const composer = screen.getByLabelText('Composer')
    await u.click(composer)
    fireEvent.keyUp(composer, { key: ' ' })

    fireEvent.click(trigger())
    expect(menu()).not.toBeNull()
    expect(document.activeElement).toBe(composer)
  })

  it('a click on an open row closes it unless a hover opened it (a screen reader sends no pointer events)', async () => {
    const u = user()
    render()
    fireEvent.click(trigger()) // an assistive activation: detail 0, no key press
    expect(menu()).not.toBeNull()
    fireEvent.click(trigger())
    expect(menu()).toBeNull()
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    await u.hover(trigger())
    await u.click(trigger())
    expect(menu()).not.toBeNull() // opened by hover: the click that follows keeps it
  })

  it('Escape with the menu open closes it and goes no further (the keymap behind it does not see it)', async () => {
    const u = user()
    render()
    const behind = vi.fn()
    window.addEventListener('keydown', behind)
    await u.hover(trigger())
    await u.keyboard('{Escape}')
    window.removeEventListener('keydown', behind)
    expect(menu()).toBeNull()
    expect(behind).not.toHaveBeenCalled()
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

  it('walks the items with the arrow keys, wrapping, and Home and End', async () => {
    const u = user()
    render()
    trigger().focus()
    await u.keyboard('{ArrowUp}')
    const items = screen.getAllByRole('menuitem')
    expect(document.activeElement).toBe(items.at(-1))
    await u.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(items[0])
    await u.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(items.at(-1))
    await u.keyboard('{Home}')
    expect(document.activeElement).toBe(items[0])
    await u.keyboard('{End}')
    expect(document.activeElement).toBe(items.at(-1))
    await u.keyboard('{ArrowDown}{ArrowDown}')
    expect(document.activeElement).toBe(items[1])
  })

  it('a pick navigates and closes the menu', async () => {
    const u = user()
    render()
    await u.hover(trigger())
    await u.click(screen.getByRole('menuitem', { name: /^Schedules/ }))
    expect(where()).toBe('/schedules')
    expect(menu()).toBeNull()
  })

  it('a keyboard pick returns focus to the Settings row when the menu closes', async () => {
    const u = user()
    render()
    act(() => trigger().focus())
    await u.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: /^Inbox/ }))

    await u.keyboard('{Enter}')
    expect(where()).toBe('/t/inbox')
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(trigger())
  })

  it('the hover grace returns focus to the Settings row if a menu item is still focused', async () => {
    const u = user()
    render()
    await u.hover(trigger())
    const inbox = screen.getByRole('menuitem', { name: /^Inbox/ })
    act(() => inbox.focus())
    await u.unhover(trigger())

    expect(document.activeElement).toBe(inbox)
    pastGrace()
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(trigger())
  })

  it('a mouse press on Report a bug leaves the item available for the click', async () => {
    const u = user()
    const open = vi.spyOn(bugReport, 'openBugReport').mockResolvedValue(undefined)
    try {
      render()
      act(() => trigger().focus())
      await u.keyboard('{ArrowDown}')
      const inbox = screen.getByRole('menuitem', { name: /^Inbox/ })
      expect(document.activeElement).toBe(inbox)
      const report = screen.getByRole('menuitem', { name: 'Report a bug' })
      // WebKit can blur the old item without focusing a tabIndex=-1 button on mouse down.
      if (fireEvent.mouseDown(report, { button: 0 })) fireEvent.blur(inbox, { relatedTarget: null })

      expect(screen.queryByRole('menuitem', { name: 'Report a bug' })).toBe(report)
      fireEvent.click(report)
      expect(open).toHaveBeenCalledOnce()
      expect(menu()).toBeNull()
    } finally {
      open.mockRestore()
    }
  })

  it('Settings is the last menu item and opens the settings screen', async () => {
    const u = user()
    render()
    await u.hover(trigger())
    await u.click(screen.getByRole('menuitem', { name: 'Settings' }))
    expect(where()).toBe('/settings')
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

  it('a tap outside closes a menu a tap opened', async () => {
    const u = user()
    render()
    await u.pointer({ keys: '[TouchA]', target: trigger() })
    expect(menu()).not.toBeNull()
    await u.pointer({ keys: '[TouchA]', target: screen.getByRole('navigation', { name: 'Primary' }) })
    expect(menu()).toBeNull()
  })
})

describe('the row on the screens the menu leads to', () => {
  for (const [route, name] of [
    ['/t/inbox', 'Inbox'],
    ['/terminal', 'Terminal'],
    ['/settings/account', 'Settings'],
  ] as const)
    it(`is lit on ${route}${name === 'Settings' ? '' : ' and names where you are'}`, () => {
      render({ route })
      expect(trigger().className).toContain('bg-chrome-active')
      if (name !== 'Settings') expect(trigger().textContent).toContain(`now in ${name}`)
    })

  it('is not lit on a thread', () => {
    render({ route: '/t/general' })
    expect(trigger().className).not.toContain('bg-chrome-active')
    expect(trigger().textContent).not.toContain('now in')
  })
})

describe('the dot on the folded row', () => {
  it('is absent when nothing needs you', () => {
    render()
    expect(screen.queryByRole('img', { name: /needs you/ })).toBeNull()
  })

  it('names Inbox when it has an unread reply, and the menu item keeps its own count', async () => {
    render({ inboxUnread: 3 })
    const dot = within(trigger()).getByRole('img', { name: 'Inbox needs you' })
    expect(dot).toBeTruthy()
    await user().hover(trigger())
    const item = screen.getByRole('menuitem', { name: /Inbox/ })
    expect(within(item).getByRole('img', { name: '3 unread' })).toBeTruthy()
  })

  it('names Schedules when the scheduler needs a look, and both when both do', async () => {
    render({ stuck: true })
    expect(within(trigger()).getByRole('img', { name: 'Schedules need you' })).toBeTruthy()
    cleanup()
    render({ stuck: true, inboxUnread: 1 })
    expect(within(trigger()).getByRole('img', { name: 'Inbox and Schedules need you' })).toBeTruthy()
  })
})
