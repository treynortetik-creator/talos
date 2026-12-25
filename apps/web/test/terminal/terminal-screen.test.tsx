import { NativeToWeb } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { QuoteInChat } from '../../src/features/terminal/remote/QuoteInChat.tsx'
import { rememberedTab, useTerminalSessions } from '../../src/features/terminal/sessions.ts'
import { TerminalScreen } from '../../src/features/terminal/TerminalScreen.tsx'
import { DESKTOP_UA_MARK } from '../../src/lib/native/detect.ts'
import { getShell, installShell } from '../../src/lib/native/shell.ts'

// The "Quote in chat" action on the remote terminal: it quotes the owner's selection into the draft of the thread the view
// belongs to (Main's into the thread last open), never in a shell view, and sends nothing itself.
describe('quote in chat', () => {
  afterEach(() => {
    cleanup()
    useComposerStore.setState(useComposerStore.getInitialState())
  })

  const add = () => screen.getByRole('button', { name: /quote in chat/i })

  describe('QuoteInChat', () => {
    it('puts the selection in the target thread draft, labelled with the session, and says so', async () => {
      const onQuoted = vi.fn()
      render(<QuoteInChat target="t-1" name="Build" shell={false} text={'a\nb'} onQuoted={onQuoted} />)
      await userEvent.click(add())
      const q = useComposerStore.getState().quotes['t-1']
      expect(q).toHaveLength(1)
      expect(q?.[0]).toMatchObject({ label: 'Build · 2 lines', text: 'a\nb' })
      expect(screen.getByRole('status').textContent).toMatch(/draft/i)
      expect(onQuoted).toHaveBeenCalled()
    })
    it("sends Main's selection to the thread last open, and says what to do when there is none", async () => {
      useComposerStore.setState({ lastBox: 'general' })
      const { rerender } = render(<QuoteInChat target="main" name="Main agent" shell={false} text="x" />)
      await userEvent.click(add())
      expect(useComposerStore.getState().quotes.general).toHaveLength(1)
      useComposerStore.setState(useComposerStore.getInitialState())
      rerender(<QuoteInChat target="main" name="Main agent" shell={false} text="y" />)
      await userEvent.click(add())
      expect(useComposerStore.getState().quotes).toEqual({})
      expect(screen.getByRole('status').textContent).toMatch(/open a chat/i)
    })
  })
})

// The Terminal screen's tab strip, driven by the messages the Mac app really sends (parsed by the protocol's own schema). Only the
// shell is faked: the bridge posts into an array. What leaves the page is the `terminal_view` rect and session, and `terminal_resume`.
describe('terminal tabs', () => {
  afterEach(cleanup)

  const posted: Array<Record<string, unknown>> = []
  const views = () => posted.filter((m) => m.type === 'terminal_view')

  const item = (o: Record<string, unknown> & { id?: string }) => ({
    name: 'X',
    state: 'live',
    key: null,
    panel: 'terminal',
    action: null,
    detail: '',
    ...o,
  })
  const LIST = [
    item({ id: 'main', name: 'Main', state: 'working', key: '1' }),
    item({ id: 'trip', name: 'OC Test', state: 'idle', key: '2' }),
    item({
      id: 'p',
      name: 'Work',
      state: 'parked',
      key: '3',
      panel: 'resume',
      action: 'resume',
      detail: 'Parked to save memory.',
    }),
    item({
      id: 'q',
      name: 'Penny Gothic',
      state: 'needs_you',
      key: '4',
      detail: 'Waiting on a "trust this folder" prompt.',
    }),
    item({
      id: 'f',
      name: 'Broken',
      state: 'failed',
      key: '5',
      panel: 'error',
      detail: 'It exited at once (start_failed).',
    }),
  ]

  /** A native message, parsed by the page's own schema first, exactly as `bridge.receive` does. */
  function fromMac(m: unknown) {
    const parsed = NativeToWeb.parse(m)
    act(() => {
      if (parsed.type === 'terminal_sessions') useTerminalSessions.getState().setItems(parsed.items)
      if (parsed.type === 'terminal_resume_result')
        useTerminalSessions.getState().setResume(parsed.thread_id, parsed.outcome)
      if (parsed.type === 'terminal_select') useTerminalSessions.getState().requestSelect(parsed.session)
    })
  }
  const list = (items: unknown[] = LIST) => fromMac({ type: 'terminal_sessions', items })

  beforeEach(() => {
    posted.length = 0
    sessionStorage.clear()
    useTerminalSessions.getState().reset()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ left: 240, top: 44, width: 880, height: 700, right: 1120, bottom: 744, x: 240, y: 44 }) as DOMRect,
    )
    if (!getShell()) {
      const scope: Record<string, unknown> = {
        webkit: {
          messageHandlers: { talos: { postMessage: (m: unknown) => posted.push(m as Record<string, unknown>) } },
        },
        navigator: { userAgent: `Mozilla/5.0${DESKTOP_UA_MARK}1.0` },
      }
      scope.top = scope
      expect(installShell(scope)).not.toBeNull()
    }
  })
  afterEach(() => vi.restoreAllMocks())

  const mount = () =>
    render(
      <MemoryRouter initialEntries={['/terminal']}>
        <Routes>
          <Route path="/terminal" element={<TerminalScreen />} />
          <Route path="/" element={<p>home</p>} />
        </Routes>
      </MemoryRouter>,
    )
  const tab = (name: RegExp | string) => screen.getByRole('tab', { name })
  const rect = { x: 240, y: 44, width: 880, height: 700 }

  describe('the strip', () => {
    it('has a tab for the agent ("Main" from the Mac app) and every thread with its state word, as a tablist', () => {
      mount()
      list()
      expect(screen.getByRole('tablist', { name: 'Agents' })).toBeTruthy()
      const names = screen.getAllByRole('tab').map((t) => t.textContent)
      expect(names).toEqual(['Your agentworking', 'OC Testlive', 'Workparked', 'Penny Gothicneeds you', 'Brokenfailed'])
      expect(tab(/^Your agent/).getAttribute('aria-selected')).toBe('true')
      expect(tab(/^OC Test/).getAttribute('aria-selected')).toBe('false')
      expect(tab(/^Work/).getAttribute('aria-keyshortcuts')).toBe('Control+3')
    })

    it('a click selects a tab, tells the Mac which session, and remembers it for this window', () => {
      mount()
      list()
      fireEvent.click(tab(/^OC Test/))
      expect(tab(/^OC Test/).getAttribute('aria-selected')).toBe('true')
      expect(views().at(-1)).toEqual({ type: 'terminal_view', rect, session: 'trip' })
      expect(rememberedTab()).toBe('trip')
      cleanup()
      mount() // the same window opens the screen again: the last tab is still the one
      expect(tab(/^OC Test/).getAttribute('aria-selected')).toBe('true')
    })
  })

  describe('what stands in place of the terminal', () => {
    it('a live thread keeps the terminal space and the footer line; a parked one gets the Resume panel and closes the native view', () => {
      mount()
      list()
      fireEvent.click(tab(/^OC Test/))
      expect(screen.queryByTestId('terminal-panel')).toBeNull()
      expect(screen.getByText(/Typing here goes to OC Test's agent/)).toBeTruthy()
      fireEvent.click(tab(/^Work/))
      const panel = screen.getByTestId('terminal-panel')
      expect(panel.dataset.panel).toBe('resume')
      expect(within(panel).getByText('Parked to save memory.')).toBeTruthy()
      expect(within(panel).getByRole('button', { name: 'Resume' })).toBeTruthy()
      expect(views().at(-1)).toEqual({ type: 'terminal_view', rect: null, session: 'p' })
      fireEvent.click(tab(/^OC Test/))
      expect(views().at(-1)).toEqual({ type: 'terminal_view', rect, session: 'trip' })
    })

    it("Resume asks the Mac for that thread only, shows the Mac's answer, and the answer is not carried to another tab", () => {
      mount()
      list()
      fireEvent.click(tab(/^Work/))
      fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
      expect(posted.filter((m) => m.type === 'terminal_resume')).toEqual([{ type: 'terminal_resume', thread_id: 'p' }])
      expect(screen.getByRole('button', { name: 'Asking…' }).getAttribute('aria-disabled')).toBe('true')
      fireEvent.click(screen.getByRole('button', { name: 'Asking…' })) // a second press while waiting asks nothing more
      expect(posted.filter((m) => m.type === 'terminal_resume')).toHaveLength(1)
      fromMac({ type: 'terminal_resume_result', thread_id: 'p', outcome: 'asked' })
      expect(screen.getByTestId('terminal-resume-note').textContent).toMatch(/Asked to resume your agent/)
      expect(screen.getByRole('button', { name: 'Resume' }).getAttribute('aria-disabled')).toBe('false')
      fireEvent.click(tab(/^Broken/))
      expect(screen.getByTestId('terminal-resume-note').textContent).toBe('')
      expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull()
    })

    it('a Mac that never answers is reported as no answer, not left looking like it worked', () => {
      vi.useFakeTimers()
      try {
        mount()
        list()
        fireEvent.click(tab(/^Work/))
        fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
        act(() => {
          vi.advanceTimersByTime(6100)
        })
        expect(screen.getByTestId('terminal-resume-note').textContent).toMatch(/didn't answer/)
        expect(screen.getByRole('button', { name: 'Resume' }).getAttribute('aria-disabled')).toBe('false')
      } finally {
        vi.useRealTimers()
      }
    })

    it('a session that parks while shown swaps the terminal for the panel, and back when it is live again', () => {
      mount()
      list()
      fireEvent.click(tab(/^OC Test/))
      list(
        LIST.map((i) =>
          i.id === 'trip' ? { ...i, state: 'parked', panel: 'resume', action: 'resume', detail: 'Parked.' } : i,
        ),
      )
      expect(screen.getByTestId('terminal-panel').dataset.panel).toBe('resume')
      expect(views().at(-1)).toEqual({ type: 'terminal_view', rect: null, session: 'trip' })
      list()
      expect(screen.queryByTestId('terminal-panel')).toBeNull()
      expect(views().at(-1)).toEqual({ type: 'terminal_view', rect, session: 'trip' })
    })
  })

  describe('leaving', () => {
    it('closing the screen on a thread tab tells the Mac to close the view', () => {
      const view = mount()
      list()
      fireEvent.click(tab(/^OC Test/))
      view.unmount()
      expect(views().at(-1)).toEqual({ type: 'terminal_view', rect: null })
    })
  })
})
