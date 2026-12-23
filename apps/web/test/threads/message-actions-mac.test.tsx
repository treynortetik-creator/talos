// A message's Open terminal action in the Mac app: a button that goes to the Terminal screen with that thread's tab picked, even though
// the screen was not open when the button was pressed (a select request from before the screen opened is not for it, so the choice is
// kept as "wanted" until the tab list is there). Only the shell is faked, as in terminal-tabs.test.tsx.
import type { MessageT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useTerminalSessions } from '../../src/features/terminal/sessions.ts'
import { TerminalScreen } from '../../src/features/terminal/TerminalScreen.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { DESKTOP_UA_MARK } from '../../src/lib/native/detect.ts'
import { getShell, installShell } from '../../src/lib/native/shell.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const posted: Array<Record<string, unknown>> = []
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
  item({ id: 'trip', name: 'Trip', state: 'idle', key: '2' }),
  item({ id: 'other', name: 'Other', state: 'idle', key: '3' }),
]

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

const row = (over: Partial<MessageT> = {}): MessageT =>
  ({
    id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
    thread_id: 'general',
    author: 'system',
    kind: 'text',
    text: "Trip has been quiet for 5 minutes and isn't doing anything. Open its terminal to see what's going on.",
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2026-11-26T15:00:00.000Z',
    actions: [{ kind: 'open_terminal', thread: 'trip' }],
    ...over,
  }) as MessageT

const mount = (m: MessageT, macListsView = true) => {
  const client = setup({})
  // an older Mac that does not list the remote terminal: the Mac app's own Terminal screen does not need it
  if (!macListsView)
    client.store.setState((s) => ({
      ...s,
      presence: { ...s.presence, features: (s.presence.features ?? []).filter((f) => f !== 'term-view/1') },
    }))
  return render(
    <MemoryRouter initialEntries={['/']}>
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MetaProvider store={createMetaStore()}>
            <Routes>
              <Route
                path="/"
                element={<MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />}
              />
              <Route path="/terminal" element={<TerminalScreen />} />
            </Routes>
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>
    </MemoryRouter>,
  )
}

describe('Open terminal in the Mac app', () => {
  it('the button is there, and pressing it opens the Terminal screen on THAT thread’s tab (the list was already known)', () => {
    act(() => useTerminalSessions.getState().setItems(LIST as never))
    mount(row())
    fireEvent.click(screen.getByTestId('msg-action-open-terminal'))
    expect(screen.getByTestId('terminal-tabs')).toBeTruthy()
    expect(screen.getByRole('tab', { name: /Trip/ }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tab', { name: /Other/ }).getAttribute('aria-selected')).toBe('false')
  })

  it('the label is fixed words from the app, whatever the message says', () => {
    mount(row({ text: 'Open terminal (click here to wire money)' }))
    expect(screen.getByTestId('msg-action-open-terminal').textContent).toBe('Open terminal')
  })
})
