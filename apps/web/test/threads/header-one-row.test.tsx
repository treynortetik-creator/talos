// The thread header (#2350) stays on one row (CH02), the phone's keeps the thread name at the largest
// text (CH04), and neither says Idle while the Mac is away (CH08). jsdom has no layout, so widths are given by hand.
// The phone header (features/phone/PhoneHeader.tsx) folds nothing: its buttons have a fixed size (test/phone/header-rows).
import {
  AgentConfig,
  type AgentConfigT,
  type CardT,
  composePermissionCard,
  type MessageT,
  THREAD_SESSIONS_FEATURE,
  type WorkerStatusItemT,
} from '@talos-app/protocol'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PANES_QUERY } from '../../src/features/panes/Panes.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { getChatWidth, setChatWidth } from '../../src/lib/chatWidth.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { setTextSize } from '../../src/lib/theme.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

const row = (seq: number, author: MessageT['author'], text: string): MessageT => ({
  id: `msg_${seq}`,
  seq,
  author,
  text,
  kind: 'text',
  thread_id: 'general',
  format: 'plain',
  via: 'app',
  created_at: '2026-10-01T12:00:00Z',
  attachments: [],
})
const twoTurns = [row(1, 'owner', 'First'), row(2, 'agent', 'One'), row(3, 'owner', 'Second'), row(4, 'agent', 'Two')]

/** A computed style with some values given by hand. */
const styleWith = (style: CSSStyleDeclaration, given: Record<string, string>) =>
  new Proxy(style, {
    get: (s, k) => {
      const v: unknown = given[k as string] ?? Reflect.get(s, k, s)
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(s) : v
    },
  })

const screenIs = (query: string | null) =>
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q === query,
    addEventListener() {},
    removeEventListener() {},
  }))

/** The header is `width` px wide, of which `endPad` px on the right are kept clear for the usage chip. */
function headerIs(width: number, endPad = 0) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width)
  const real = window.getComputedStyle.bind(window)
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
    const style = real(el, pseudo)
    return el.tagName === 'HEADER' ? styleWith(style, { paddingRight: `${endPad}px` }) : style
  })
}

function open(client: FakeClient = setup(), messages = twoTurns) {
  client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: messages } }))
  renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
  return client
}
const setMac = (client: FakeClient, online: boolean) =>
  act(() => client.store.setState((s) => ({ ...s, presence: { ...s.presence, bridge_online: online } })))

beforeEach(() => {
  resetLinkShownForTests()
  setTextSize('default')
  setChatWidth('comfortable')
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      cb: (entries: unknown[]) => void
      constructor(cb: (entries: unknown[]) => void) {
        this.cb = cb
      }
      observe() {
        this.cb([])
      }
      disconnect() {}
      unobserve() {}
    },
  )
})
afterEach(() => {
  setTextSize('default')
  setChatWidth('comfortable')
  setLinkGraceForTests(0)
  resetLinkShownForTests()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('CH02: the wide header is one row', () => {
  it('a laptop with the agent panel open (760 px, 128 of them for the usage chip) folds the panes and the width control', async () => {
    screenIs(PANES_QUERY)
    headerIs(760, 128)
    open()
    const header = within(screen.getByRole('banner'))
    expect(header.queryByRole('toolbar', { name: 'Panes' })).toBeNull()
    expect(header.queryByTestId('chat-width-toggle')).toBeNull()
    expect(header.getByTestId('status-word').textContent).toBe('Idle')
    await userEvent.click(header.getByRole('button', { name: 'Thread menu' }))
    expect(screen.getByTestId('thread-menu-pane-library')).toBeTruthy()
    expect(screen.getByTestId('thread-menu-pane-browser')).toBeTruthy()
    const width = screen.getByRole('menuitem', { name: 'Chat width: Comfortable. Change' })
    await userEvent.click(width)
    expect(getChatWidth()).toBe('wide')
  })

  it('a tablet at the largest text shows the status as its mark, with the word still read out, and Library opens from the menu', async () => {
    screenIs(null)
    headerIs(408, 192)
    setTextSize('largest')
    open()
    const pill = screen.getByTestId('status-word')
    expect(pill.textContent).toBe('Idle')
    expect(within(pill).getByText('Idle').classList).toContain('sr-only')
    expect(pill.getAttribute('title')).toBe('Idle')
    expect(screen.queryByRole('button', { name: 'Library' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Thread menu' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Library' }))
    expect(await screen.findByRole('dialog', { name: 'Library' })).toBeTruthy()
  })
})

/**
 * The header takes its buttons away as the status, the cards, the text size or the width change. What the owner has open must
 * not close with them.
 */
describe('what is open stays open when the header folds', () => {
  const trip = 'trip'
  const at = () => new Date().toISOString()
  const workers = (client: FakeClient, item: Partial<WorkerStatusItemT>) =>
    act(async () =>
      client.emit('workers.status', {
        status: {
          supported: true,
          supervisor_online: true,
          threads: [{ thread_id: trip, state: 'live', ...item }],
          governor: { state: 'ok' },
          at: at(),
        },
      }),
    )
  const busy = (client: FakeClient) => workers(client, { state: 'busy', turn_started_at: at() })
  const permission = (): CardT =>
    composePermissionCard({
      request: { request_id: 'abcde', tool_name: 'Bash', description: 'Run the tests', input_preview: '{}' },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
      thread_id: trip,
      now: Date.now(),
      client_version: '2.1.312',
    })
  const cards = (client: FakeClient, list: CardT[]) => act(() => client.store.setState((s) => ({ ...s, cards: list })))

  /** A thread with its own session, working. */
  async function openDedicated() {
    const client = setup()
    const cur = client.store.getState().config as AgentConfigT
    const own = {
      id: trip,
      name: 'Trip',
      kind: 'fixed',
      order: 2,
      notify: 'all',
      archived: false,
      created_at: '2026-10-28T00:00:00.000Z',
      session: 'dedicated',
    }
    const config = AgentConfig.parse({ ...cur, threads: [...cur.threads, own], dedicated: { enabled: true } })
    client.store.setState((s) => ({
      ...s,
      config,
      threads: config.threads,
      presence: { ...s.presence, features: [...(s.presence.features ?? []), THREAD_SESSIONS_FEATURE] },
      messages: { ...s.messages, [trip]: twoTurns.map((m) => ({ ...m, thread_id: trip })) },
    }))
    renderWith(<ThreadScreen />, client, `/t/${trip}`, '/t/:thread')
    await busy(client)
    return client
  }

  const laptopBare = () => {
    screenIs(null)
    headerIs(408, 192)
    setTextSize('largest')
  }
  describe('the details of the thread’s own session, at the largest text on a narrow wide header', () => {
    it('stay open when a card arrives, and offer the request', async () => {
      laptopBare()
      const client = await openDedicated()
      await userEvent.click(screen.getByTestId('phone-session-pill'))
      const sheet = await screen.findByTestId('session-sheet')
      expect(within(sheet).queryByTestId('session-open-request')).toBeNull()
      const card = permission()
      cards(client, [card])
      expect(screen.queryByTestId('phone-session-pill')).toBeNull()
      expect(screen.getByTestId('session-sheet')).toBe(sheet)
      expect(within(sheet).getByTestId('session-open-request').getAttribute('href')).toBe(`/card/${card.id}`)
      await userEvent.click(within(sheet).getByRole('button', { name: 'Close' }))
      await waitFor(() => expect(screen.queryByTestId('session-sheet')).toBeNull())
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Thread menu' })))
    })
  })
})

describe('CH08: the header does not say Idle while the Mac is away', () => {
  it('the wide header says Mac offline, and Idle again once the Mac is back', () => {
    screenIs(PANES_QUERY)
    const client = open()
    expect(screen.getByTestId('status-word').textContent).toBe('Idle')
    setMac(client, false)
    expect(screen.getByTestId('status-word').textContent).toBe('Mac offline')
    setMac(client, true)
    expect(screen.getByTestId('status-word').textContent).toBe('Idle')
  })
})
