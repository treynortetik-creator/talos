import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { readOpens, recordOpen, withOpens } from '../../src/features/palette/frecency.ts'
import { buildItems, type ItemInput } from '../../src/features/palette/items.ts'
import { OPENS_KEY } from '../../src/features/palette/opensKey.ts'
import { Palette } from '../../src/features/palette/Palette.tsx'
import { usePalette } from '../../src/features/palette/store.ts'
import { getSessionController } from '../../src/features/session/store.ts'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { ShortcutsSection } from '../../src/features/settings/ShortcutsSection.tsx'
import { SETTINGS_INDEX, settingsLink } from '../../src/features/settings/settingsIndex.ts'
import { NewThread } from '../../src/features/threads/ThreadSettings.tsx'
import { enterApproval } from '../../src/lib/approvalOpen.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { DEFAULT_KEYMAP } from '../../src/lib/keymap.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { getTheme } from '../../src/lib/theme.ts'
import { Shell } from '../../src/Shell.tsx'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'

function SearchProbe() {
  return <div data-testid="search">{useLocation().search}</div>
}

function Where() {
  const l = useLocation()
  return <div data-testid="where">{`${l.pathname}${l.search}`}</div>
}

// Esc and input-method keys in the command palette (a real Radix dialog): Esc with text clears it and the palette stays; an
// empty box closes it once; a held, modified or input-method Esc never closes it; an input-method Enter runs nothing.
describe('escape', () => {
  afterEach(() => {
    fireEvent.keyUp(window, { key: 'Enter' })
    act(() => usePalette.getState().close())
    cleanup()
  })

  const input = () => screen.getByRole('combobox') as HTMLInputElement
  const isOpen = () => screen.queryByRole('combobox') !== null

  function mount() {
    render(
      <ClientProvider client={setup({ cards: [] })}>
        <MemoryRouter initialEntries={['/t/general']}>
          <Palette mac phone={false} hasSession={false} ctx={{}} />
        </MemoryRouter>
      </ClientProvider>,
    )
    act(() => usePalette.getState().open('palette'))
    fireEvent.change(input(), { target: { value: 'abc' } })
  }

  describe('Esc in the palette box', () => {
    it('with text it clears and the palette stays; then an empty box closes it', () => {
      mount()
      fireEvent.keyDown(input(), { key: 'Escape' })
      expect(input().value).toBe('')
      expect(isOpen()).toBe(true)
      fireEvent.keyDown(input(), { key: 'Escape' })
      expect(isOpen()).toBe(false)
    })
  })
})

// Palette pages: Theme, Text size, Code font and Code size open as a sub-list; Backspace on an empty box goes back with the earlier query.
describe('pages', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    act(() => usePalette.getState().close())
    cleanup()
    localStorage.clear()
  })

  const input = () => screen.getByRole('combobox')
  const mount = () => {
    renderWith(<Palette mac />, setup({}), '/')
    act(() => usePalette.getState().open('palette'))
  }

  describe('in the box', () => {
    it('Backspace on an empty box goes back from a list, with the words typed before', () => {
      mount()
      fireEvent.change(input(), { target: { value: 'change theme' } })
      fireEvent.keyDown(input(), { key: 'Enter' })
      expect((input() as HTMLInputElement).value).toBe('')
      fireEvent.keyDown(input(), { key: 'Backspace' })
      expect((input() as HTMLInputElement).value).toBe('change theme')
    })

    it('typing "dark" at the top offers "Theme: Dark", and choosing it sets dark', () => {
      mount()
      fireEvent.change(input(), { target: { value: 'dark' } })
      fireEvent.click(screen.getByRole('option', { name: /Theme: Dark/ }))
      expect(getTheme()).toBe('dark')
    })
  })
})

// The palette: items and their shortcut labels come from the keymap table; it only OPENS a Needs-you card and never answers one.
describe('palette', () => {
  afterEach(() => {
    fireEvent.keyUp(window, { key: 'Enter' }) // a run by key leaves Enter swallowed until it comes up
    act(() => usePalette.getState().close())
    cleanup()
  })

  const entry = (id: string) => {
    const e = DEFAULT_KEYMAP.find((x) => x.id === id)
    if (!e) throw new Error(id)
    return e
  }
  const open = (mode: 'palette' = 'palette') => act(() => usePalette.getState().open(mode))
  const input = () => screen.getByRole('combobox')
  const loc = () => screen.getByTestId('location').textContent
  const search = () => screen.getByTestId('search').textContent

  function mount(over: { phone?: boolean; macApp?: boolean } = {}) {
    const card = makeCard({ title: 'Reply to the venue' })
    const client = setup({ cards: [card] })
    const resolve = vi.spyOn(client, 'resolveCard')
    const send = vi.spyOn(client, 'sendMessage')
    renderWith(
      <>
        <Palette mac phone={over.phone ?? false} macApp={over.macApp ?? false} />
        <SearchProbe />
      </>,
      client,
      '/',
    )
    return { client, card, resolve, send }
  }

  describe('doing things', () => {
    it('a thread name then Enter opens that thread', () => {
      const { client } = mount()
      open()
      const t = client.store.getState().threads.find((x) => !x.archived)
      fireEvent.change(input(), { target: { value: (t?.name ?? '').slice(0, 4) } })
      fireEvent.keyDown(input(), { key: 'Enter' })
      expect(loc()).toBe(`/t/${t?.id}`)
      expect(screen.queryByRole('combobox')).toBeNull()
    })
    it('the arrows move the highlight, and Enter runs the row that has it', () => {
      const mounted = mount()
      open()
      const label = (id: string) => document.getElementById(id)?.textContent ?? ''
      const marked = () => input().getAttribute('aria-activedescendant') ?? ''
      const { client } = mounted
      // not the fixture's second thread: that is the Inbox, which has no row in a list (hasRow in useThreads.ts)
      const one = client.store.getState().threads.find((t) => !t.archived)
      const two = { ...one!, id: 'trip-two', name: 'Trip two' }
      act(() =>
        client.store.setState({
          threads: [{ ...one!, name: 'Trip one' }, two],
        }),
      )
      fireEvent.change(input(), { target: { value: 'trip' } })
      const first = label(marked())
      fireEvent.keyDown(input(), { key: 'ArrowDown' })
      const second = label(marked())
      expect([first, second].map((x) => /Trip (one|two)/.test(x))).toEqual([true, true])
      expect(second).not.toBe(first)
      fireEvent.keyDown(input(), { key: 'Enter' })
      expect(loc()).toBe(`/t/${second.includes('Trip one') ? one?.id : two.id}`)
    })

    it('text that matches nothing offers to search messages, in the existing search screen', () => {
      mount()
      open()
      fireEvent.change(input(), { target: { value: 'zzqq' } })
      fireEvent.keyDown(input(), { key: 'Enter' })
      expect(loc()).toBe('/search')
      expect(search()).toBe('?q=zzqq')
    })
  })

  describe('Needs you: open, never answer', () => {
    it('the top-card item opens the card and sends nothing', () => {
      const { card, resolve, send } = mount()
      open()
      fireEvent.change(input(), { target: { value: entry('topCard').label } })
      fireEvent.keyDown(input(), { key: 'Enter' })
      expect(loc()).toBe(`/card/${card.id}`)
      expect(resolve).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })
  })
})

// The palette with an empty box starts with the threads opened last; typing forgives a slip or a missing accent; and what this
describe('recent', () => {
  const NOW = Date.UTC(2026, 9, 23)
  const MIN = 60_000
  const NAMES = ['Garden', 'Reseña del libro', 'Taxes', 'Release list', 'Relay notes']
  const threads = NAMES.map((name, n) => ({ id: `t${n}`, name }))
  const base: ItemInput = {
    mode: 'palette',
    query: '',
    keymap: DEFAULT_KEYMAP,
    macApp: false,
    mac: true,
    showKeys: true,
    threads,
    cards: [],
    currentThreadId: null,
    commands: [],
    hasSession: false,
    hasSidebar: false,
  }
  const items = (over: Partial<ItemInput> = {}) => {
    const i = { ...base, ...over }
    return buildItems({ ...i, now: NOW, threads: withOpens(i.threads, i.currentThreadId) })
  }
  const labels = (over: Partial<ItemInput> = {}) => items(over).map((i) => i.label)

  const realMatchMedia = window.matchMedia
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    act(() => usePalette.getState().close())
    cleanup()
    localStorage.clear()
    window.matchMedia = realMatchMedia
    vi.restoreAllMocks()
  })

  describe('an empty box', () => {
    it('lists the threads opened last first, each thread once, without the one on screen', () => {
      recordOpen('t0', threads, undefined, NOW - 3 * MIN)
      recordOpen('t2', threads, undefined, NOW - 2 * MIN)
      recordOpen('t4', threads, undefined, NOW - MIN)
      const got = labels({ currentThreadId: 't4' })
      expect(got.slice(0, 2)).toEqual(['Taxes', 'Garden'])
      for (const n of NAMES)
        expect(
          got.filter((l) => l === n),
          n,
        ).toHaveLength(1)
      expect(got.at(-1)).toBe(DEFAULT_KEYMAP.find((e) => e.id === 'searchMessages')?.label)
    })
  })

  describe('what this device remembers', () => {
    it('forgets a thread that is gone', () => {
      recordOpen('t0', threads)
      recordOpen('t1', threads.slice(1))
      expect([...readOpens().keys()]).toEqual(['t1'])
    })

    it('is emptied at sign-out', async () => {
      recordOpen('t0', threads, 'gar')
      await clearLocalData(createMemoryStorage())
      expect(localStorage.getItem(OPENS_KEY)).toBeNull()
    })
  })
})

// Review fixes: a plain word never sends a slash command; a held Enter never leaks past the palette; focus returns only on Esc or Close;
// the palette stays out of an open dialog and the approval sheet; IME Enter does nothing; no Keyboard shortcuts item on a phone.
describe('review', () => {
  afterEach(() => {
    fireEvent.keyUp(window, { key: 'Enter' }) // a run by key leaves Enter swallowed until it comes up
    act(() => usePalette.getState().close())
    cleanup()
    document.body.querySelectorAll('[data-test-foreign]').forEach((n) => {
      n.remove()
    })
  })
  const where = () => screen.getByTestId('where').textContent
  const input = () => screen.getByRole('combobox')
  const open = () => act(() => usePalette.getState().open('palette'))
  const type = (v: string) => fireEvent.change(input(), { target: { value: v } })

  async function mount(
    over: { phone?: boolean; hasSession?: boolean; toggleSession?: () => boolean; extra?: React.ReactNode } = {},
  ) {
    const client = setup({ cards: [] })
    const send = vi.spyOn(client, 'sendMessage').mockResolvedValue({ clientMsgId: 'x', state: 'sent' })
    const ctl = getSessionController(client)
    const run = vi.spyOn(ctl, 'runPalette')
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/t/general']}>
          <Routes>
            <Route
              path="*"
              element={
                <>
                  <Palette
                    mac
                    phone={over.phone ?? false}
                    hasSession={over.hasSession ?? false}
                    ctx={over.toggleSession ? { toggleSession: over.toggleSession } : {}}
                  />
                  {over.extra}
                </>
              }
            />
          </Routes>
          <Where />
        </MemoryRouter>
      </ClientProvider>,
    )
    // the fake mod sends its command list once the controller is running
    await waitFor(() => expect(ctl.store.getState().inventory).toBeTruthy())
    return { client, send, run }
  }

  describe('a slash command is only ever sent on purpose', () => {
    it('a plain word lists no command; Enter searches messages with that word, and nothing is sent', async () => {
      const { send, run } = await mount()
      open()
      type('deploy')
      expect(screen.queryByRole('option', { name: /\/deploy/ })).toBeNull()
      expect(screen.getAllByRole('option')[0]?.textContent).toMatch(/Search messages/)
      fireEvent.keyDown(input(), { key: 'Enter' })
      expect(where()).toBe('/search?q=deploy')
      expect(send).not.toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
    })
    it('/deploy (Mac only) is listed as blocked, with the composer’s reason, and Enter sends nothing', async () => {
      const { send, run } = await mount()
      open()
      type('/deploy')
      const opt = screen.getByRole('option', { name: /\/deploy/ })
      expect(opt.getAttribute('aria-disabled')).toBe('true')
      expect(opt.textContent).toMatch(/At the Mac only/)
      fireEvent.keyDown(input(), { key: 'Enter' })
      expect(send).not.toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
      expect(screen.getByRole('status').textContent).toMatch(/At the Mac only/)
      expect(screen.getByRole('combobox')).toBeTruthy() // still open, saying why
    })
    it('an allowed /release-notes is sent, and the outcome is shown', async () => {
      const { send, run } = await mount()
      open()
      type('/release-notes')
      const opt = screen.getByRole('option', { name: /\/release-notes/ })
      expect(opt.getAttribute('aria-disabled')).not.toBe('true')
      fireEvent.keyDown(input(), { key: 'Enter' })
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      expect(run).toHaveBeenCalledTimes(1)
      expect(send.mock.calls[0]?.[0]).toMatchObject({ threadId: 'general', text: '/release-notes' })
      await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Sent/))
    })
  })

  describe('Enter in the palette', () => {
    it('a held Enter after running "Agent panel" never reaches the message box (no send)', async () => {
      const toggle = vi.fn(() => true)
      const sent = vi.fn()
      await mount({
        hasSession: true,
        toggleSession: toggle,
        extra: <textarea aria-label="Message" onKeyDown={(e) => e.key === 'Enter' && sent()} />,
      })
      open()
      type('Agent panel')
      fireEvent.keyDown(input(), { key: 'Enter' })
      expect(toggle).toHaveBeenCalledTimes(1)
      const box = screen.getByLabelText('Message')
      const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
      fireEvent(box, held)
      expect(held.defaultPrevented).toBe(true)
      expect(sent).not.toHaveBeenCalled()
      // once the key is up, Enter is the page's again
      fireEvent.keyUp(box, { key: 'Enter' })
      fireEvent.keyDown(box, { key: 'Enter' })
      expect(sent).toHaveBeenCalledTimes(1)
    })
  })

  describe('focus', () => {
    it('goes back where it was on Esc', async () => {
      await mount({ extra: <button type="button">Opener</button> })
      const opener = screen.getByRole('button', { name: 'Opener' })
      opener.focus()
      open()
      await waitFor(() => expect(document.activeElement).toBe(input()))
      fireEvent.keyDown(input(), { key: 'Escape' })
      await waitFor(() => expect(document.activeElement).toBe(opener))
    })
    it('does not go back after an item ran: the key that ran it must not land on the old button', async () => {
      await mount({ extra: <button type="button">Opener</button> })
      const opener = screen.getByRole('button', { name: 'Opener' })
      opener.focus()
      open()
      type('Nyx')
      fireEvent.keyDown(input(), { key: 'Enter' })
      await waitFor(() => expect(screen.queryByRole('combobox')).toBeNull())
      await new Promise((r) => setTimeout(r, 50))
      expect(document.activeElement).not.toBe(opener)
    })
  })

  describe('dialogs and the approval sheet own the keyboard', () => {
    function shell(extra?: React.ReactNode) {
      const client = setup({ cards: [] })
      render(
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={['/']}>
            <Routes>
              <Route element={<Shell />}>
                <Route
                  path="*"
                  element={
                    <>
                      <Where />
                      {extra}
                    </>
                  }
                />
              </Route>
            </Routes>
          </MemoryRouter>
        </ClientProvider>,
      )
    }
    const ctrl = (code: string, key: string) =>
      act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { code, key, ctrlKey: true, cancelable: true })))

    it('Ctrl+K and Ctrl+J inside the New thread sheet do not wipe it', async () => {
      shell(<NewThread sheet={{ name: 'Draft name', onCreated: () => {} }} />)
      fireEvent.click(screen.getByTestId('new-thread-bottom'))
      await screen.findByRole('dialog')
      ctrl('KeyK', 'k')
      ctrl('KeyJ', 'j')
      expect(usePalette.getState().mode).toBeNull()
      expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('Draft name')
    })
    it('nothing opens under the approval sheet', async () => {
      shell()
      let release = () => {}
      act(() => {
        release = enterApproval()
      })
      ctrl('KeyK', 'k')
      ctrl('KeyJ', 'j')
      ctrl('Slash', '/')
      ctrl('KeyF', 'f')
      expect(usePalette.getState().mode).toBeNull()
      expect(where()).toBe('/')
      act(() => release())
      ctrl('KeyK', 'k')
      await waitFor(() => expect(usePalette.getState().mode).toBe('palette'))
    })
  })
})

// Individual settings are found from the palette: a result opens the owning section and focuses the control.
describe('settings items', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const base = {
    mode: 'palette' as const,
    keymap: DEFAULT_KEYMAP,
    macApp: false,
    mac: true,
    showKeys: true,
    threads: [],
    cards: [],
    currentThreadId: null,
    commands: [],
    hasSession: false,
    hasSidebar: false,
  }

  describe('settings in the palette', () => {
    it('a result opens the owning section at the control', () => {
      const it = buildItems({ ...base, query: 'quiet hours', phone: false }).find((i) => i.id === 'setting-quiet-on')
      expect(it?.run).toEqual({
        type: 'act',
        act: { kind: 'nav', to: '/settings/notifications-voice?section=notifications#quiet-on' },
      })
      expect(it?.hint).toBe('Settings · Notifications')
    })
  })

  describe('opening a setting from a link', () => {
    it('every entry anchor is a control in its section', async () => {
      // a computer-sized window: Keyboard shortcuts is not listed on a phone
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('min-width'), media: q }))
      for (const e of SETTINGS_INDEX) {
        cleanup()
        // the rows a phone alone offers are looked for in a phone-sized window
        const phoneOnly = e.offered?.() === false
        vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('min-width') !== phoneOnly, media: q }))
        renderWith(<SettingsScreen />, setup({}), `${settingsLink(e)}`, '/settings/:section')
        await waitFor(() => expect(document.getElementById(e.anchor), e.anchor).not.toBeNull())
      }
    })
  })
})

// Settings lists the shortcuts, from the keymap table; the phone does not show them.
describe('shortcuts section', () => {
  afterEach(cleanup)

  it('a shortcut that is taken names its owner and cannot be saved; Escape keeps the old one', () => {
    renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
    const edit = { name: /Edit shortcut for Command palette/ }
    fireEvent.click(screen.getByRole('button', edit))
    const box = screen.getByRole('textbox', { name: 'Keybinding for Command palette' })
    fireEvent.keyDown(box, { key: 'j', code: 'KeyJ', metaKey: true })
    expect(screen.getByRole('alert').textContent).toContain('Notifications')
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(box, { key: 'Escape', code: 'Escape' })
    expect(screen.getByRole('button', edit).textContent).toBe('⌘K')
  })

  it('records a replacement for an existing shortcut, then restores its default', () => {
    renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
    const edit = () => screen.queryByRole('button', { name: /Edit shortcut for Command palette/i })
    expect(edit()).toBeTruthy()
    fireEvent.click(edit()!)
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Keybinding for Command palette' }), {
      key: 'p',
      code: 'KeyP',
      metaKey: true,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(edit()?.textContent).toBe('⌘P')
    cleanup()
    renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
    expect(edit()?.textContent).toBe('⌘P')
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Command palette' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reset to default' }))
    expect(edit()?.textContent).toBe('⌘K')
  })
})
