// @vitest-environment jsdom
// The phone header review: hidden characters at a match's edge, the raw feed's Conversation tab, double taps, and what
// sign-out and "Report a bug" depend on being wired.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { noteChat, reportFromChat } from '../../src/features/bugreport/fromChat.ts'
import { openBugReport } from '../../src/features/bugreport/store.ts'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { Marked } from '../../src/features/search/Marked.tsx'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { setup } from '../cards/helpers.tsx'

vi.mock('../../src/features/bugreport/store.ts', async (o) => ({ ...(await o<object>()), openBugReport: vi.fn() }))
vi.mock('../../src/features/curtain/entry.tsx', async (o) => ({
  ...(await o<object>()),
  useCurtainAvailable: () => true,
}))
vi.mock('../../src/features/curtain/RawThread.tsx', () => ({ RawThread: () => <p>raw events</p> }))

beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollIntoView = vi.fn()
  vi.mocked(openBugReport).mockClear()
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('max-width'),
    media: q,
    addEventListener() {},
    removeEventListener() {},
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

let go: (to: string) => void
function Probe() {
  const nav = useNavigate()
  go = (to) => void nav(to)
  return <output data-testid="location">{useLocation().pathname}</output>
}
const at = () => screen.getByTestId('location').textContent

function mount(entries: string[] = ['/threads', '/t/general']) {
  const client = setup()
  const messages = [1, 2].map((n) => ({
    id: `m_01JBF3V7Q8K2M4N6P8R0S2000${n}`,
    seq: n,
    author: 'owner',
    text: `ask ${n}`,
    kind: 'text',
    thread_id: 'general',
    format: 'plain',
    via: 'app',
    created_at: `2026-01-0${n}T12:00:00Z`,
    attachments: [],
  }))
  client.store.setState((s) => ({ ...s, messages: { general: messages as never } }))
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
        <PhoneChrome />
        <Routes>
          <Route path="/threads" element={<p>the list</p>} />
          <Route path="/t/:thread" element={<ThreadScreen />} />
          <Route path="/settings" element={<SettingsScreen />} />
        </Routes>
        <Probe />
      </MemoryRouter>
    </ClientProvider>,
  )
  return client
}
const magnifier = () => screen.getByTestId('thread-search-button')
const panel = () => within(screen.getByTestId('thread-search'))
const gone = () => waitFor(() => expect(screen.queryByTestId('thread-search')).toBeNull())
/** Two taps with no redraw between them. */
const twice = (el: Element) =>
  act(() => {
    ;(el as HTMLElement).click()
    ;(el as HTMLElement).click()
  })

it.each([
  ['a non-joiner inside a word, half marked', 'می‌خواهم', [[3, 8]]],
  ['the joiner of a marked heart', '❤️ ok', [[0, 1]]],
  ['an emoji cut at its joiner', '👩‍💻', [[0, 2]]],
] as const)('1: %s shows no codes', (_, text, marks) => {
  const { container } = render(<Marked text={text} marks={marks} />)
  expect(container.textContent).toBe(text)
})

describe('4: a second tap before the redraw', () => {
  it.each([
    ['Close', () => twice(screen.getByRole('button', { name: 'Close search' }))],
    [
      'a turn',
      () => {
        fireEvent.click(panel().getByRole('tab', { name: 'Conversation' }))
        twice(panel().getAllByTestId('turn-row')[0] as Element)
      },
    ],
  ])('on %s takes one step back', async (_, tap) => {
    mount()
    fireEvent.click(magnifier())
    tap()
    await gone()
    expect(at()).toBe('/t/general')
  })
})

it('3: after sign-out, "Report a bug" no longer goes to the last chat', async () => {
  noteChat('/t/general')
  await clearLocalData(createMemoryStorage())
  const to = vi.fn()
  await reportFromChat(to)
  expect(to).not.toHaveBeenCalled()
})
