// Find inside the open conversation: the bar steps through every match where it stands, on the phone and in a wide window.
// jsdom has no layout: scroll geometry is modelled by hand, so these prove what the app decides, not what an engine paints.

import { type MessageT, SearchHit } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type ActionCtx, runAction } from '../../src/features/palette/actions.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { noteOpen } from '../../src/lib/threadOpens.ts'
import { LocationProbe, setup } from '../cards/helpers.tsx'

const msg = (seq: number, text: string, over: Partial<MessageT> = {}): MessageT => ({
  id: `m_01JBF3V7Q8K2M4N6P8R0S${String(seq).padStart(5, '0')}`,
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq,
  created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) + seq * 60_000).toISOString(),
  ...over,
})
const hit = (m: MessageT) =>
  SearchHit.parse({
    message_id: m.id,
    thread_id: m.thread_id,
    seq: m.seq ?? null,
    author: m.author,
    kind: m.kind,
    via: 'app',
    created_at: m.created_at,
    match_in: 'text',
    snippet: m.text,
    marks: [],
  })

/** Sixty rows, so nothing pages by itself: a reply with the word twice, then one more further down. */
const loaded = [
  ...Array.from({ length: 57 }, (_, i) => msg(70 + i, `plain row ${i}`)),
  msg(127, 'An apricot, and another Apricot.'),
  msg(128, 'nothing here'),
  msg(129, 'the last APRICOT'),
]

let phone = true
beforeEach(() => {
  phone = true
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('max-width') && phone,
    media: q,
    addEventListener() {},
    removeEventListener() {},
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

type Page = { hits: ReturnType<typeof hit>[]; nextCursor: null; totalEstimate: number; index: 'ready' }
const found = (...ms: MessageT[]): Page => ({
  hits: ms.map(hit),
  nextCursor: null,
  totalEstimate: ms.length,
  index: 'ready',
})

function open(answer: Page = found(), rows = loaded) {
  const c = setup()
  const search = vi.fn().mockResolvedValue(answer)
  Object.assign(c, { search: { search } })
  const loadHistory = vi.fn<typeof c.loadHistory>(async () => ({ hasMore: false }))
  c.loadHistory = loadHistory
  c.store.setState((s) => ({ ...s, messages: { ...s.messages, general: rows }, readySeq: 1, connection: 'online' }))
  render(
    <ClientProvider client={c}>
      <MemoryRouter initialEntries={['/t/general']}>
        <Routes>
          <Route path="/t/:thread" element={<ThreadScreen />} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </ClientProvider>,
  )
  return { c, search, loadHistory }
}

const box = () => screen.getByPlaceholderText('Find in this thread') as HTMLInputElement
const count = () => screen.getByTestId('find-count').textContent
const type = (value: string) => fireEvent.change(box(), { target: { value } })
// by name in the markup: a role query walks all sixty rows each time it is asked
const button = (name: string) => {
  const all = Array.from(document.querySelectorAll('button'))
  const el = all.find((b) => (b.getAttribute('aria-label') ?? b.textContent) === name)
  if (!el) throw new Error(`no button "${name}"`)
  return el
}
const press = (name: string) => fireEvent.click(button(name))
/** The bar as the shortcut opens it; on the phone the magnifier opens the list of results first. */
const openBar = async () => {
  await waitFor(() => expect(document.querySelector('[data-testid="thread-screen"]')).toBeTruthy())
  chord()
}
/** At the first match, going up waits for the Mac to say whether older messages hold more. */
const previousReady = () => waitFor(() => expect(button('Previous match').getAttribute('aria-disabled')).toBe('false'))
const chord = (nav = vi.fn()) => {
  const ctx = { nav, threads: [], currentThreadId: 'general' } as unknown as ActionCtx
  let ran = false
  act(() => {
    ran = runAction({ kind: 'ui', name: 'findInThread' }, ctx)
  })
  return { ran, nav }
}

it('a result tapped under the phone magnifier opens the bar in the place of the header, on that message', async () => {
  open(found(loaded[57] as MessageT))
  fireEvent.click(await waitFor(() => button('Search this thread')))
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'apricot' } })
  fireEvent.click(await screen.findByTestId('hit-row'))
  await waitFor(() => expect(box().value).toBe('apricot'))
  expect(screen.queryByTestId('thread-search')).toBeNull()
  // the two words in the tapped reply are matches 1 and 2 of 3
  await waitFor(() => expect(count()).toBe('1 of 3'))
})

it('on the phone the find bar puts itself in the place of the header, and steps through matches in the chat', async () => {
  open()
  await openBar()
  expect(document.activeElement).toBe(box())
  expect(screen.getByTestId('phone-header').parentElement?.className).toContain('hidden')
  type('apricot')
  await waitFor(() => expect(count()).toMatch(/^\d of 3$/))
  const start = Number(count()?.[0])
  // twice in one reply, once in the last: three stops, and round again
  const seen = [start]
  for (let i = 0; i < 3; i++) {
    press('Next match')
    seen.push(Number(count()?.[0]))
  }
  expect(new Set(seen.slice(0, 3))).toEqual(new Set([1, 2, 3]))
  expect(seen[3]).toBe(start)
  await previousReady()
  press('Previous match')
  expect(Number(count()?.[0])).toBe(seen[2])
  // still the live chat: the words stay, the message box stays, and the address did not move
  expect(box().value).toBe('apricot')
  expect(screen.getByRole('textbox', { name: 'Message' })).toBeTruthy()
  expect(screen.getByTestId('location').textContent).toBe('/t/general')
  expect(screen.queryByTestId('context-view')).toBeNull()
  press('Close find')
  expect(screen.queryByTestId('find-bar')).toBeNull()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Search this thread' }))
})

it('times, receipts and buttons are not matches', async () => {
  open(found(), [...loaded, msg(130, 'mine', { author: 'owner', receipt: 'seen' })])
  await openBar()
  type('copy')
  expect(await screen.findByText('Nothing found yet in the newer messages.')).toBeTruthy()
  expect(count()).toBe('')
})

it('goes back into older messages the Mac found, loads them into the chat and stops on the match', async () => {
  const old = msg(20, 'apricot from long ago')
  const { c, search, loadHistory } = open(found(...loaded.slice(-3, -2), old))
  const pages = [[msg(50, 'middle page')], [old, msg(21, 'after it')]]
  loadHistory.mockImplementation(async () => {
    const page = pages.shift() ?? []
    c.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [...page, ...(s.messages.general ?? [])] } }))
    return { hasMore: true }
  })
  await openBar()
  type('apricot')
  await waitFor(() => expect(count()).toMatch(/of 3\+$/))
  expect(search).toHaveBeenCalledWith(expect.objectContaining({ sort: 'newest' }))
  while (!count()?.startsWith('1 ')) press('Previous match')
  expect(loadHistory).not.toHaveBeenCalled()
  press('Previous match')
  await waitFor(() => expect(count()).toBe('1 of 4'))
  expect(loadHistory).toHaveBeenCalledTimes(2)
  expect(screen.getByText('apricot from long ago')).toBeTruthy()
})

it.each([
  ['Close find', false, 830],
  // the thread was opened again meanwhile: every open lands at the end, and that is the place from then on
  ['Close find', true, 6000],
])('%s goes back to where the owner was reading (thread opened again: %s)', async (leave, again, place) => {
  open()
  const el = await screen.findByTestId('timeline')
  Object.defineProperties(el, { clientHeight: { value: 400 }, scrollHeight: { value: 6000 } })
  const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-msg-id]'))
  // each row is 100 px tall, one under the other, moving with the scroller
  for (const [i, row] of rows.entries())
    row.getBoundingClientRect = () => new DOMRect(0, i * 100 - el.scrollTop, 300, 100)
  const rangeRect = vi.fn(function (this: Range) {
    const row = this.startContainer.parentElement?.closest('[data-msg-id]') as HTMLElement
    return row.getBoundingClientRect()
  })
  Range.prototype.getBoundingClientRect = rangeRect
  el.getBoundingClientRect = () => new DOMRect(0, 0, 300, 400)
  try {
    el.scrollTop = 830
    fireEvent.scroll(el)
    await openBar()
    type('apricot')
    await waitFor(() => expect(count()).toMatch(/of 3$/))
    expect(el.scrollTop).toBeGreaterThan(5000) // the match is on screen
    if (again) act(() => noteOpen('/t/general'))
    press(leave)
    expect(screen.queryByTestId('find-bar')).toBeNull()
    expect(el.scrollTop).toBe(place)
  } finally {
    delete (Range.prototype as Partial<Range>).getBoundingClientRect
  }
})
