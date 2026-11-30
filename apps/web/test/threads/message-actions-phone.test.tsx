// A message's `actions` on the phone or in a browser (no Mac app shell): Open terminal is there when the Mac lists the remote terminal
// (term-view/1) and goes to the Terminal screen's cards, picking nothing; with a Mac that does not list it, the row is its text alone.
// (Its own file: the Mac shell, once installed, stays installed for the rest of a test file.)
import type { MessageT } from '@talos-app/protocol'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { canOpenTerminal } from '../../src/features/terminal/openTerminal.ts'
import { useTerminalSessions } from '../../src/features/terminal/sessions.ts'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { getShell } from '../../src/lib/native/shell.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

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

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>
}

const mount = (m: MessageT, listsView = true) => {
  const client = setup({})
  client.store.setState((s) => ({
    ...s,
    presence: {
      ...s.presence,
      features: listsView
        ? [...new Set([...(s.presence.features ?? []), 'term-view/1'])]
        : (s.presence.features ?? []).filter((f) => f !== 'term-view/1'),
    },
  }))
  return render(
    <MemoryRouter initialEntries={['/t/general']}>
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MetaProvider store={createMetaStore()}>
            <Routes>
              <Route
                path="/t/general"
                element={<MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />}
              />
              <Route path="*" element={<Where />} />
            </Routes>
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>
    </MemoryRouter>,
  )
}

describe('a message with an Open terminal action, on the phone or in a browser', () => {
  it('with no Mac shell, canOpenTerminal follows what the Mac lists: the remote terminal (term-view/1) or nothing', () => {
    expect(getShell()).toBeNull()
    expect(canOpenTerminal()).toBe(false)
    expect(canOpenTerminal(['term-type/1'])).toBe(false)
    expect(canOpenTerminal(['term-view/1'])).toBe(true)
  })

  it('a Mac that lists the remote terminal: Open terminal is there and goes to the Terminal screen, picking no thread', async () => {
    mount(row())
    expect(screen.getByText(/has been quiet for 5 minutes/)).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: /open terminal/i }))
    expect(screen.getByTestId('where').textContent).toBe('/terminal')
    expect(useTerminalSessions.getState().wanted).toBeNull() // the cards are picked by a tap there, never by the action
  })

  it('a Mac that does not list it: the text and no button', () => {
    mount(row(), false)
    expect(screen.getByText(/has been quiet for 5 minutes/)).toBeTruthy()
    expect(screen.queryByTestId('msg-action-open-terminal')).toBeNull()
    expect(screen.queryByRole('button', { name: /open terminal/i })).toBeNull()
  })

  it('a message with no actions is drawn as it always was', () => {
    mount(row({ actions: undefined, text: 'A plain notice' }))
    expect(screen.getByText('A plain notice')).toBeTruthy()
    expect(screen.queryByTestId('msg-actions')).toBeNull()
  })
})
