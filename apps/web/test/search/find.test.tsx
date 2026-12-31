import { Message, type MessageT, newId, SearchHit } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ActionCtx, runAction } from '../../src/features/palette/actions.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

describe('find in conversation', () => {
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

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn()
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
    renderWith(<ThreadScreen />, c, '/t/general', '/t/:thread')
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
  const chord = () => {
    const ctx = { nav: vi.fn(), threads: [], currentThreadId: 'general' } as unknown as ActionCtx
    act(() => {
      runAction({ kind: 'ui', name: 'findInThread' }, ctx)
    })
  }

  it('goes back into older messages the Mac found, loads them into the chat and stops on the match', async () => {
    const old = msg(20, 'apricot from long ago')
    const { c, search, loadHistory } = open(found(...loaded.slice(-3, -2), old))
    const pages = [[msg(50, 'middle page')], [old, msg(21, 'after it')]]
    loadHistory.mockImplementation(async () => {
      const page = pages.shift() ?? []
      c.store.setState((s) => ({
        ...s,
        messages: { ...s.messages, general: [...page, ...(s.messages.general ?? [])] },
      }))
      return { hasMore: true }
    })
    await openBar()
    type('apricot')
    await waitFor(() => expect(count()).toMatch(/of 3\+$/))
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ sort: 'newest' }))
    for (let i = 0; i < 2 && !count()?.startsWith('1 '); i++) press('Previous match')
    expect(count()).toMatch(/^1 /)
    expect(loadHistory).not.toHaveBeenCalled()
    press('Previous match')
    await waitFor(() => expect(count()).toBe('1 of 4'))
    expect(screen.getByText('apricot from long ago')).toBeTruthy()
  })
})

// The phone's one search: what the Library, the thread search and Browse turns could do is all here.
describe('phone search', () => {
  beforeEach(() => {
    localStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('max-width') || q.includes('reduced-motion'),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    }))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('keeps Search out of bug reports and replies unread until the chat is uncovered', async () => {
    const client = setup()
    renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
    fireEvent.click(screen.getByRole('button', { name: 'Search this thread' }))
    const panel = await screen.findByTestId('thread-search')
    expect(panel.hasAttribute('data-no-capture')).toBe(true)
    const mark = vi.spyOn(client, 'markThreadRead')
    const rows = client.store.getState().messages.general ?? []
    const reply = Message.parse({ ...rows[0], id: newId('m'), seq: 2 })
    act(() => client.store.setState({ messages: { general: [...rows, reply] }, unread: { general: 1 } }))
    fireEvent(document, new Event('visibilitychange'))
    expect(mark).not.toHaveBeenCalled()
    fireEvent.touchStart(panel, { touches: [{ clientX: 30, clientY: 50 }] })
    fireEvent.touchMove(panel, { touches: [{ clientX: 55, clientY: 50 }] })
    fireEvent.touchEnd(panel, { changedTouches: [{ clientX: 200, clientY: 50 }] })
    await waitFor(() => expect(mark).toHaveBeenCalledWith('general', 2))
  })
})
