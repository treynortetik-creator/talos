// In the Mac app the Terminal screen is a native view, and the only thing that leaves the page is the `terminal_view` message to the
// shell: no request to the relay, no socket frame. In a browser or on a phone it is the read-only view (test/terminal/remote-*.test.ts).
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RemoteTerminalScreen from '../../src/features/terminal/remote/RemoteTerminalScreen.tsx'
import { handOver } from '../../src/features/terminal/remote/runOnMac.ts'
import { TerminalScreen } from '../../src/features/terminal/TerminalScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { DESKTOP_UA_MARK } from '../../src/lib/native/detect.ts'
import { getShell, installShell } from '../../src/lib/native/shell.ts'
import { setup } from '../cards/helpers.tsx'

// jsdom cannot draw xterm: its place stays empty
vi.mock('../../src/features/terminal/remote/xtermMount.ts', () => ({
  FONT_MAX: 14,
  mountTerminal: () => new Promise(() => {}),
}))

afterEach(cleanup)

const box = { x: 240, y: 0, width: 880, height: 780 }
const posted: unknown[] = []
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () =>
      ({
        left: box.x,
        top: box.y,
        width: box.width,
        height: box.height,
        right: box.x + box.width,
        bottom: box.y + box.height,
        x: box.x,
        y: box.y,
      }) as DOMRect,
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('in a browser or on a phone (no Mac app)', () => {
  it("after a play button's shell ended, the menu's Terminal shows the cards and opens nothing", async () => {
    vi.useFakeTimers()
    const client = setup()
    const opens = () => client.fakeTerm.sent.filter((f) => f.type === 'term.open')
    const settle = () => act(() => vi.advanceTimersByTimeAsync(100))
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[{ pathname: '/terminal', state: { run: handOver('ls\n') } }]}>
          <RemoteTerminalScreen />
          <Link to="/terminal">Terminal</Link>
        </MemoryRouter>
      </ClientProvider>,
    )
    await settle()
    expect(opens()).toMatchObject([{ tier: 'shell' }])
    client.fakeTerm.end('idle')
    await settle()
    expect(screen.getByTestId('terminal-run-ended')).toBeTruthy()
    fireEvent.click(screen.getByText('Terminal'))
    await settle()
    expect(screen.getByTestId('terminal-card')).toBeTruthy()
    expect(opens()).toHaveLength(1)
  })

  it('Switch to typing, then Open, types into the terminal that was being watched', async () => {
    const client = setup()
    client.store.setState((st) => ({
      threads: [{ ...st.threads[0], id: 'bee', name: 'Bee', session: 'dedicated', runtime: 'sdk' } as never],
    }))
    const opens = () => client.fakeTerm.sent.filter((f) => f.type === 'term.open')
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/terminal']}>
          <RemoteTerminalScreen />
        </MemoryRouter>
      </ClientProvider>,
    )
    fireEvent.change(await screen.findByTestId('terminal-target'), { target: { value: 'bee' } })
    fireEvent.click(screen.getByTestId('terminal-watch'))
    fireEvent.click(await screen.findByTestId('terminal-switch-typing'))
    fireEvent.click(await screen.findByTestId('terminal-open-type'))
    await waitFor(() => expect(opens()).toHaveLength(2))
    expect(opens()[1]).toMatchObject({ target: 'bee', tier: 'type' })
  })
})

describe('in the Mac app', () => {
  beforeEach(() => {
    // Installed once for the file (the shell is a page-wide singleton), after the browser tests above have run.
    if (!getShell()) {
      const scope: Record<string, unknown> = {
        webkit: { messageHandlers: { talos: { postMessage: (m: unknown) => posted.push(m) } } },
        navigator: { userAgent: `Mozilla/5.0${DESKTOP_UA_MARK}1.0` },
      }
      scope.top = scope
      expect(installShell(scope)).not.toBeNull()
    }
  })

  it('closes the view while a sheet or dialog is open, because the terminal would sit over it', async () => {
    render(
      <ClientProvider client={setup()}>
        <MemoryRouter initialEntries={['/terminal']}>
          <TerminalScreen />
        </MemoryRouter>
      </ClientProvider>,
    )
    expect(posted.at(-1)).toEqual({ type: 'terminal_view', rect: box })
    const sheet = document.createElement('div')
    sheet.setAttribute('role', 'dialog')
    sheet.setAttribute('data-state', 'open')
    document.body.appendChild(sheet)
    await waitFor(() => expect(posted.at(-1)).toEqual({ type: 'terminal_view', rect: null }))
    sheet.remove()
    await waitFor(() => expect(posted.at(-1)).toEqual({ type: 'terminal_view', rect: box }))
  })
})
