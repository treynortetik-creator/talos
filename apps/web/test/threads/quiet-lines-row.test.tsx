// The quiet notice's pane lines are drawn under it, as plain text, only while the app holds them (they are never saved, so a reload shows the
// notice alone). A row without lines is exactly what it was.

import type { MessageT } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { useQuietLines } from '../../src/features/threads/quietLines.ts'
import { QUIET_LINES_CAPTION } from '../../src/features/threads/quietLinesWords.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)
beforeEach(() => useQuietLines.getState().clear())

const ID = 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3'
const row = (over: Partial<MessageT> = {}): MessageT =>
  ({
    id: ID,
    thread_id: 'general',
    author: 'system',
    kind: 'text',
    text: "Trip has been quiet for 5 minutes and isn't doing anything. Open its terminal to see what's going on.",
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2026-11-26T15:00:00.000Z',
    ...over,
  }) as MessageT

const mount = (m: MessageT) =>
  render(
    <MemoryRouter>
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={setup({})}>
          <MetaProvider store={createMetaStore()}>
            <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>
    </MemoryRouter>,
  )

it('a changed setting: the way back is behind a tap, not in the sentence', () => {
  mount(row({ text: 'Your agent is called Atlas now.\nTo undo: Agent name back to Talos.' }))
  expect(screen.getByText('Your agent is called Atlas now.')).toBeTruthy()
  const undo = screen.getByTestId('notice-undo') as HTMLDetailsElement
  expect(undo.open).toBe(false)
  expect(undo.textContent).toContain('Agent name back to Talos')
})

describe('the quiet notice with pane lines', () => {
  it('shows the lines the app holds for that message, one per row, under the notice', () => {
    act(() => useQuietLines.getState().set(ID, ['Reading the file', 'Running the tests']))
    mount(row())
    const box = screen.getByTestId('quiet-lines')
    expect([...box.querySelectorAll('li')].map((l) => l.textContent)).toEqual(['Reading the file', 'Running the tests'])
  })

  it('a fixed caption keeps pane text from posing as Talos, and a bug-report screenshot leaves the box out', () => {
    act(() => useQuietLines.getState().set(ID, ['Reading the file']))
    mount(row())
    const box = screen.getByTestId('quiet-lines-box')
    expect(box.getAttribute('data-no-capture')).toBe('')
    expect(box.textContent).toContain(QUIET_LINES_CAPTION)
  })

  it('signing out (or any local wipe) forgets the lines', async () => {
    act(() => useQuietLines.getState().set(ID, ['secret-ish line']))
    await clearLocalData(createMemoryStorage())
    expect(useQuietLines.getState().byMessage).toEqual({})
  })

  it('text is text: markup in a line is shown as it is, never made into elements', () => {
    act(() => useQuietLines.getState().set(ID, ['<img src=x onerror=alert(1)>']))
    const { container } = mount(row())
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByTestId('quiet-lines').textContent).toBe('<img src=x onerror=alert(1)>')
  })
})
