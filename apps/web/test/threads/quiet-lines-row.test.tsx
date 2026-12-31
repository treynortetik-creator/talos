// The quiet notice's pane lines are drawn under it, as plain text, only while the app holds them (they are never saved, so a reload shows the
// notice alone). A row without lines is exactly what it was.

import { cleanClaudeMenu, type MessageT, QUESTION_LINE, QUESTION_LINE_NO_CARD } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { useQuietLines } from '../../src/features/threads/quietLines.ts'
import { QUIET_LINES_CAPTION } from '../../src/features/threads/quietLinesWords.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { setup } from '../cards/helpers.tsx'
import { messageTree } from '../helpers/message.tsx'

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

const mount = (m: MessageT, client = setup({})) => render(<MemoryRouter>{messageTree(m, client)}</MemoryRouter>)

describe('the quiet notice with pane lines', () => {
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

it("the line about Claude's own question quotes it only while it is asked, and its one button leads to the terminal", () => {
  const client = setup({})
  mount(row({ text: QUESTION_LINE + QUESTION_LINE_NO_CARD }), client)
  const line = screen.getByTestId('question-line')
  const status = (item: object, app_features = ['question-wait']) => {
    const threads = [{ thread_id: 'general', state: 'live' as const, ...item }]
    const at = '2026-11-26T15:00:05.000Z'
    const s = { supported: true, supervisor_online: true, governor: { state: 'ok' as const }, at, app_features }
    act(() => client.emit('workers.status', { status: { ...s, threads } }))
  }
  const key = `ghp_${'a1B2'.repeat(9)}`
  const menu = cleanClaudeMenu({ title: `Keep\u0007 ${key}?`, choices: ['Apply', 'Keep 1M'] })
  status({ needs_you: { kind: 'a prompt', since: '2026-11-26T14:59:50.000Z', menu } })
  expect(line.querySelector('blockquote')?.textContent).toMatch(/^“Keep .*”Choices: “Apply”, “Keep 1M”$/)
  expect(line.textContent).not.toMatch(/card|ghp_|a1B2/)
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Open terminal'])
  status({}, []) // an older Mac app: nobody has looked
  expect(line.textContent).toBe(QUESTION_LINE + QUESTION_LINE_NO_CARD)
  status({})
  expect(line.textContent).toBe("Claude's question is settled.")
})
