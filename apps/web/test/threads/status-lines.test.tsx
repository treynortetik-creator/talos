import { API_UNREACHABLE_LABEL, type AttachmentRefT, type MessageT, type SessionStateT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildHome, STALE_STATUS_MS } from '../../src/features/home/groups.ts'
import { STILL_WORKING_TEXT } from '../../src/features/session/movedTurn.ts'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { LIVE_REPLY_STALE_MS, useLiveReply } from '../../src/features/threads/liveReply.ts'
import { tidyTail } from '../../src/features/threads/liveTail.ts'
import { BottomBar } from '../../src/features/threads/Nav.tsx'
import { StatusWord } from '../../src/features/threads/StatusPill.tsx'
import { offerStopped, StoppedStrip } from '../../src/features/threads/StoppedStrip.tsx'
import { ThreadBanner } from '../../src/features/threads/ThreadBanner.tsx'
import { ThreadFooter } from '../../src/features/threads/ThreadFooter.tsx'
import { ThreadScreen, ThreadView } from '../../src/features/threads/ThreadScreen.tsx'
import { resetAnnouncerForTests } from '../../src/lib/announce.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { RELAY_DOWN_GRACE_MS, resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { ToastProvider, ToastViewport } from '../../src/ui/toast.tsx'
import { LocationProbe, renderWith, setup } from '../cards/helpers.tsx'

function GoResearch() {
  const nav = useNavigate()
  return (
    <button type="button" data-testid="go-research" onClick={() => nav('/t/research')}>
      go
    </button>
  )
}

// #1660: Main answered while a long command it had moved to the background still runs. The bridge then says busy under a turn id
// `moved:<epoch>` with the thread the finished turn answered; the line says "Still working on it", Stop is offered, the panel does not
// say Idle, and Stop sends that id back as it would a turn's.
describe('moved working line', () => {
  afterEach(cleanup)

  const EPOCH = '0b6f6a5e-5d0a-4b53-9d5e-3f1d2c7a9e11'
  const state = (over: Partial<SessionStateT> = {}): SessionStateT => ({
    session_id: 'main-1',
    scope: 'main',
    source: 'hooks',
    capabilities: ['stop'],
    busy: true,
    turn_id: `moved:${EPOCH}`,
    turn_thread_id: 'general',
    rate_limits: [],
    surfaces: [],
    at: new Date().toISOString(),
    ...over,
  })
  const answered = (c: FakeClient) =>
    c.store.setState((s) => ({
      ...s,
      messages: {
        ...s.messages,
        general: [
          {
            id: 'm1',
            thread_id: 'general',
            author: 'owner',
            kind: 'text',
            text: 'run it',
            format: 'plain',
            attachments: [],
            via: 'app',
            seq: 1,
            created_at: new Date().toISOString(),
          },
          {
            id: 'm2',
            thread_id: 'general',
            author: 'agent',
            kind: 'text',
            text: 'Started it, it is running.',
            format: 'plain',
            attachments: [],
            via: 'app',
            seq: 2,
            created_at: new Date().toISOString(),
          },
        ] as MessageT[],
      },
    }))
  const emit = (c: FakeClient, st: SessionStateT) => act(() => c.emit('session.state', { state: st }))
  const open = (c: FakeClient, id = 'general') => renderWith(<ThreadScreen />, c, `/t/${id}`, '/t/:thread')

  describe('Main idle, a moved command runs', () => {
    it('the thread it answered shows the working line with Stop and the words for this state, not the agent’s name', async () => {
      const c = setup({ mod: 'absent' })
      answered(c)
      open(c)
      emit(c, state())
      const line = await screen.findByTestId('stop-line')
      expect(line.textContent).toContain(STILL_WORKING_TEXT)
      expect(line.textContent).not.toContain('is working…')
      await userEvent.click(within(line).getByRole('button', { name: 'Stop your agent' }))
      await waitFor(() => expect(c.sent.filter((f) => f.type === 'session.control')).toHaveLength(1))
      expect(c.sent.find((f) => f.type === 'session.control')).toMatchObject({
        action: 'stop',
        turn_id: `moved:${EPOCH}`,
      })
    })

    it('another thread than the one last answered shows no line', async () => {
      const c = setup({ mod: 'absent' })
      answered(c)
      open(c, 'side')
      emit(c, state())
      await new Promise((r) => setTimeout(r, 50)) // timing-ok: a negative check, the line would be there by now
      expect(screen.queryByTestId('stop-line')).toBeNull()
    })
  })
})

// #2072: with Claude's API blocked a sent message showed nothing for ~30 s. Between a delivered message and the first word of the
// agent (a `seen` receipt, a status row, a working thread) the thread now says "Waiting for <agent> to pick this up…", after a 15 s
// grace so the normal pickup (about 5 s) never flashes it. The relay's own "Can't reach Claude" row replaces it. Fake timers throughout.
describe('pickup line', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    Element.prototype.scrollIntoView = vi.fn()
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  let n = 0
  const msg = (author: MessageT['author'], over: Partial<MessageT> = {}): MessageT =>
    ({
      id: `m_pick_${++n}`,
      thread_id: 'general',
      author,
      kind: 'text',
      text: 'hello',
      format: 'plain',
      attachments: [],
      via: 'app',
      seq: 100 + n,
      receipt: 'delivered',
      created_at: new Date().toISOString(),
      ...over,
    }) as MessageT
  const put = (c: FakeClient, list: MessageT[]) =>
    c.store.setState((s) => ({ ...s, messages: { ...s.messages, general: list } }))
  function open(c: FakeClient) {
    return render(
      <ClientProvider client={c}>
        <MemoryRouter initialEntries={['/t/general']}>
          <Routes>
            <Route path="t/:thread" element={<ThreadView threadId="general" />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
  }
  const later = (ms: number) => act(() => void vi.advanceTimersByTime(ms))
  const line = () => screen.queryByTestId('pickup-line')

  describe('the pickup line', () => {
    it('shows 15 s after the send, not before, with the agent name and the queued line look', () => {
      const c = setup()
      put(c, [msg('owner')])
      open(c)
      later(14_999)
      expect(line()).toBeNull()
      later(2)
      const el = screen.getByTestId('pickup-line')
      expect(el.textContent).toBe('Waiting for Talos to pick this up…')
      expect(screen.getByRole('status').textContent).toBe('Waiting for Talos to pick this up…')
    })

    it('goes the moment the message is seen', () => {
      const c = setup()
      const m = msg('owner')
      put(c, [m])
      open(c)
      later(15_500)
      expect(line()).not.toBeNull()
      act(() => put(c, [{ ...m, receipt: 'seen' }]))
      expect(line()).toBeNull()
    })

    it('is not there for a message still waiting to be sent, or one the Mac refused', () => {
      const c = setup()
      const { receipt: _r, ...unsent } = msg('owner')
      put(c, [unsent as MessageT])
      open(c)
      later(20_000)
      expect(line()).toBeNull()
      act(() => put(c, [msg('owner', { receipt: 'not_delivered' })]))
      later(20_000)
      expect(line()).toBeNull()
    })
  })
})

// #1898: below 56rem the header folds its status text into an hourglass tooltip (#1784), so "Can't reach Claude right now" was
// seen by nobody. The thread keeps the same words as plain text under the newest message. jsdom measures no layout: these tests
// check that the words are present as text (not a title or tooltip, and no hidden class on the line or above it), not the pixels.
describe('queued line', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const LABEL = API_UNREACHABLE_LABEL

  function open(state: 'queued' | 'working' | 'idle', label: string | undefined) {
    Element.prototype.scrollIntoView = vi.fn()
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      statuses: {
        ...s.statuses,
        general: { thread_id: 'general', state, ...(label ? { label } : {}), since: new Date().toISOString() },
      },
    }))
    return render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/t/general']}>
          <Routes>
            <Route path="t/:thread" element={<ThreadView threadId="general" />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
  }

  // text a reader sees: not display-none by a class on the line or any ancestor, not screen-reader-only
  const shown = (el: HTMLElement) => {
    for (let n: HTMLElement | null = el; n; n = n.parentElement)
      if (n.className.split(/\s+/).some((c) => c === 'hidden' || c === 'sr-only')) return false
    return true
  }

  describe('the queued line in the thread', () => {
    it('says why the message waits, as visible text, in a wide column', () => {
      open('queued', LABEL)
      const line = screen.getByTestId('queued-line')
      expect(line.textContent).toContain(LABEL)
      expect(screen.getByRole('status').textContent).toBe(LABEL)
      expect(shown(line)).toBe(true)
    })
  })
})

// D15 working row + Stop, D17 stale rows on Home, D18 unread counts and the jump banner.
describe('status awareness', () => {
  afterEach(cleanup)
  // jsdom has no pointer capture; Radix Toast's swipe handler calls it on press.
  for (const k of ['hasPointerCapture', 'setPointerCapture', 'releasePointerCapture'] as const)
    (Element.prototype as unknown as Record<string, unknown>)[k] ??= () => false

  const iso = () => new Date().toISOString()
  let n = 0
  const msg = (thread_id: string, author: MessageT['author'], text: string, over: Partial<MessageT> = {}): MessageT =>
    ({
      id: `m_status_${++n}`,
      thread_id,
      author,
      kind: 'text',
      text,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: iso(),
      ...over,
    }) as MessageT

  function thread(client: FakeClient, id: string, name: string) {
    client.store.setState((s) => ({
      ...s,
      threads: [
        ...s.threads,
        {
          id,
          name,
          kind: 'fixed' as const,
          order: 5,
          notify: 'all' as const,
          archived: false,
          created_at: '2026-10-01T00:00:00.000Z',
        },
      ],
    }))
  }

  function openThread(client: FakeClient, id = 'general') {
    renderWith(<ThreadScreen />, client, `/t/${id}`, '/t/:thread')
  }

  describe('D15 working row', () => {
    it('shows the row with Stop when this thread is working and the mod can stop', async () => {
      const client = setup()
      client.store.setState((s) => ({
        ...s,
        statuses: { general: { thread_id: 'general', state: 'working', since: iso() } },
      }))
      openThread(client)
      act(() => client.session.patch({ busy: true, turn_id: 'turn_1' }))
      await screen.findByTestId('stop-line')
      await userEvent.click(await screen.findByRole('button', { name: 'Stop your agent' }))
      // the click starts the send; the control reaches the session only after the owner frame is built and signed (async), so
      // wait for it rather than read it at once (a loaded machine read it before it arrived)
      await waitFor(() =>
        expect(client.session.controls.at(-1)).toMatchObject({
          thread_id: 'general',
          action: 'stop',
          turn_id: 'turn_1',
        }),
      )
    })
  })

  describe('D15 working row: Stop honesty', () => {
    const working = (client: FakeClient, id = 'general', ageMs = 0) =>
      client.store.setState((s) => ({
        ...s,
        statuses: { [id]: { thread_id: id, state: 'working', since: new Date(Date.now() - ageMs).toISOString() } },
      }))

    it('no Stop once the agent has gone silent, even if its last word was busy', async () => {
      const client = setup()
      working(client)
      openThread(client)
      act(() => client.session.patch({ busy: true, turn_id: 'turn_1' }))
      await screen.findByRole('button', { name: 'Stop your agent' })
      act(() => client.session.pushStale(10 * 60_000))
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop your agent' })).toBeNull())
    })

    it('a thread with its own session shows Working from its own status but offers no Stop (Stop would hit main)', async () => {
      const client = setup()
      thread(client, 'build', 'Build')
      client.store.setState(
        (s) =>
          ({
            ...s,
            config: s.config
              ? {
                  ...s.config,
                  dedicated: { enabled: true },
                  threads: [
                    ...s.config.threads,
                    { ...(s.threads.find((t) => t.id === 'build') as object), session: 'dedicated' },
                  ],
                }
              : s.config,
          }) as typeof s,
      )
      working(client, 'build')
      openThread(client, 'build')
      act(() => client.session.patch({ busy: true, turn_id: 'turn_main' }))
      await screen.findByTestId('working-row')
      expect(screen.queryByRole('button', { name: 'Stop your agent' })).toBeNull()
    })

    it('a refused Stop says why in the row, because the panel is closed', async () => {
      const client = setup()
      working(client)
      openThread(client)
      act(() => client.session.patch({ busy: true, turn_id: 'turn_1' }))
      client.session.failNext('turn_mismatch', 'That turn already ended.')
      await screen.findByTestId('working-row')
      await userEvent.click(await screen.findByRole('button', { name: 'Stop your agent' }))
      const err = await screen.findByTestId('stop-line-error')
      expect(err.textContent).toMatch(/already ended/i)
      expect(err.getAttribute('role')).toBe('alert')
    })
  })

  describe('D17 stale rows on Home', () => {
    const NOW = Date.parse('2026-10-28T16:00:00.000Z')
    const run = (state: 'working' | 'queued', ageMs: number) => {
      const client = setup()
      client.store.setState((s) => ({
        ...s,
        statuses: { general: { thread_id: 'general', state, since: new Date(NOW - ageMs).toISOString() } },
      }))
      return buildHome(client.store.getState(), { nowMs: NOW, timeZone: 'UTC', localSnoozed: new Map() })
    }
    it('a fresh working row is listed, an old one is not', () => {
      const rows = (m: ReturnType<typeof run>) => m.groups.find((g) => g.id === 'working')?.rows.length
      expect(rows(run('working', 60_000))).toBe(1)
      expect(rows(run('working', STALE_STATUS_MS + 1))).toBe(0)
    })
  })

  describe('D18 counts', () => {
    const wrap = (client: FakeClient, ui: React.ReactNode) =>
      render(
        <ClientProvider client={client}>
          <MemoryRouter>{ui}</MemoryRouter>
        </ClientProvider>,
      )
    it('the bottom-bar Threads tab shows the unread total of the threads it lists', () => {
      const client = setup()
      client.store.setState((s) => ({ ...s, unread: { general: 7, inbox: 3 } }))
      wrap(client, <BottomBar />)
      expect(screen.getByTestId('threads-tab-count').textContent).toBe('7')
      expect(screen.getByLabelText('7 unread')).toBeTruthy()
    })
  })

  describe('D18 jump banner', () => {
    function shell(client: FakeClient, route: string) {
      return render(
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={[route]}>
            <ToastProvider swipeDirection="up">
              <Routes>
                <Route path="*" element={<ThreadBanner />} />
              </Routes>
              <ToastViewport data-testid="toast-viewport" />
            </ToastProvider>
            <LocationProbe />
            <GoResearch />
          </MemoryRouter>
        </ClientProvider>,
      )
    }
    const land = (client: FakeClient, m: MessageT) =>
      act(() =>
        client.store.setState((s) => ({
          ...s,
          messages: { ...s.messages, [m.thread_id]: [...(s.messages[m.thread_id] ?? []), m] },
          unread: { ...s.unread, [m.thread_id]: (s.unread[m.thread_id] ?? 0) + 1 },
        })),
      )

    it('a reply in another thread shows a banner, and tapping it jumps there', async () => {
      const client = setup()
      thread(client, 'research', 'Research')
      shell(client, '/t/general')
      land(client, msg('research', 'agent', 'Found three venues'))
      const b = await screen.findByTestId('thread-banner')
      expect(b.textContent).toMatch(/Research/)
      expect(b.textContent).toMatch(/Found three venues/)
      await userEvent.click(screen.getByTestId('thread-banner-open'))
      expect(screen.getByTestId('location').textContent).toBe('/t/research')
    })

    it('no banner for a thread set to Off or Needs you only', async () => {
      const client = setup()
      thread(client, 'quiet', 'Quiet')
      thread(client, 'strict', 'Strict')
      client.store.setState((s) => ({
        ...s,
        threads: s.threads.map((t) =>
          t.id === 'quiet'
            ? { ...t, notify: 'off' as const }
            : t.id === 'strict'
              ? { ...t, notify: 'needs_you' as const }
              : t,
        ),
      }))
      shell(client, '/t/general')
      land(client, msg('quiet', 'agent', 'shh'))
      land(client, msg('strict', 'agent', 'not a card'))
      await new Promise((r) => setTimeout(r, 30))
      expect(screen.queryByTestId('thread-banner')).toBeNull()
    })

    it('no banner for the thread on screen, the owner’s own rows, a silent (no unread) reply, or a replayed old one', async () => {
      const client = setup()
      thread(client, 'research', 'Research')
      shell(client, '/t/research')
      land(client, msg('research', 'agent', 'visible already'))
      land(client, msg('general', 'owner', 'mine'))
      act(() =>
        client.store.setState((s) => ({
          ...s,
          messages: { ...s.messages, general: [...(s.messages.general ?? []), msg('general', 'agent', 'silent')] },
        })),
      )
      land(client, msg('general', 'agent', 'old replay', { created_at: '2020-01-01T00:00:00.000Z' }))
      await new Promise((r) => setTimeout(r, 30))
      expect(screen.queryByTestId('thread-banner')).toBeNull()
    })
  })
})

// The status word beside a thread's title must not say Idle while this device cannot reach the server (#1766): the agent
// may be busy, and the screen cannot tell. It uses the same shown state as the banner (lib/linkShown.ts).
describe('status not connected', () => {
  beforeEach(() => {
    resetLinkShownForTests()
    setLinkGraceForTests(null)
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })
  afterEach(() => {
    vi.useRealTimers()
    setLinkGraceForTests(0)
  })

  describe('the thread status while the relay is away', () => {
    it('says Not connected, not Idle, once the drop is shown; Idle again after a stable reconnect', () => {
      const client = setup({})
      renderWith(<StatusWord state="idle" pill />, client, '/t/general', '/t/:thread')
      act(() => client.store.setState((s) => ({ ...s, connection: 'online' })))
      expect(screen.getByTestId('status-word').textContent).toBe('Idle')
      act(() => client.store.setState((s) => ({ ...s, connection: 'unreachable' })))
      act(() => {
        vi.advanceTimersByTime(RELAY_DOWN_GRACE_MS + 1_000)
      })
      expect(screen.getByTestId('status-word').textContent).toBe('Not connected')
      act(() => client.store.setState((s) => ({ ...s, connection: 'online' })))
      act(() => {
        vi.advanceTimersByTime(4_000)
      })
      expect(screen.getByTestId('status-word').textContent).toBe('Idle')
    })
  })
})

// Option B (owner, 2026-11-20): Stop is a pill on a working line under the newest message, not a button in the message box.
describe('stop line', () => {
  const announcerSays = () =>
    Array.from(document.querySelectorAll('#talos-announcer [aria-live="polite"]'), (r) => r.textContent).filter(Boolean)

  afterEach(() => {
    cleanup()
    resetAnnouncerForTests()
    vi.useRealTimers()
  })
  for (const k of ['hasPointerCapture', 'setPointerCapture', 'releasePointerCapture'] as const)
    (Element.prototype as unknown as Record<string, unknown>)[k] ??= () => false

  let n = 0
  const att: AttachmentRefT = {
    id: 'a_1',
    kind: 'image',
    mime: 'image/png',
    name: 'a.png',
    size: 3,
  } as unknown as AttachmentRefT
  const msg = (author: MessageT['author'], text: string, over: Partial<MessageT> = {}): MessageT =>
    ({
      id: `m_stop_${++n}`,
      thread_id: 'general',
      author,
      kind: 'text',
      text,
      format: 'plain',
      attachments: [],
      via: 'app',
      seq: 100 + n,
      created_at: new Date().toISOString(),
      ...over,
    }) as MessageT
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
  const setMessages = (c: FakeClient, list: MessageT[]) =>
    c.store.setState((s) => ({ ...s, messages: { ...s.messages, general: list } }))
  const working = (c: FakeClient) =>
    c.store.setState((s) => ({
      ...s,
      statuses: { general: { thread_id: 'general', state: 'working', since: new Date().toISOString() } },
    }))
  const open = (c: FakeClient) => renderWith(<ThreadScreen />, c, '/t/general', '/t/:thread')
  const sentMessages = (c: FakeClient) => c.sent.filter((f) => f.type === 'message')

  describe('the working line (screen)', () => {
    it('offers the pill for SDK Main too, which reports itself from hooks and not from the mod (#1544)', async () => {
      const c = setup({ mod: 'absent' })
      working(c)
      open(c)
      act(() =>
        c.emit('session.state', {
          state: {
            session_id: 'main-1',
            scope: 'main',
            source: 'hooks',
            capabilities: ['stop'],
            busy: true,
            turn_id: 'sdk_turn',
            rate_limits: [],
            surfaces: [],
            at: new Date().toISOString(),
          },
        }),
      )
      await userEvent.click(await screen.findByRole('button', { name: 'Stop your agent' }))
      await waitFor(() => expect(c.sent.filter((f) => f.type === 'session.control')).toHaveLength(1))
      expect(c.sent.filter((f) => f.type === 'session.control')[0]).toMatchObject({
        action: 'stop',
        turn_id: 'sdk_turn',
      })
    })

    it('stops once on a tap', async () => {
      const c = setup()
      working(c)
      open(c)
      act(() => c.session.patch({ busy: true, turn_id: 'turn_1' }))
      await userEvent.click(await screen.findByRole('button', { name: 'Stop your agent' }))
      await waitFor(() => expect(c.session.controls.filter((x) => x.action === 'stop')).toHaveLength(1))
      expect(c.session.controls.at(-1)).toMatchObject({ thread_id: 'general', action: 'stop', turn_id: 'turn_1' })
    })

    it('a refused stop says why, above the message box (not in the line), and shows no Stopped strip', async () => {
      const c = setup()
      working(c)
      open(c)
      act(() => c.session.patch({ busy: true, turn_id: 'turn_1' }))
      c.session.failNext('turn_mismatch', 'That turn already ended.')
      await userEvent.click(await screen.findByRole('button', { name: 'Stop your agent' }))
      const err = await screen.findByTestId('stop-line-error')
      expect(err.textContent).toMatch(/already ended/i)
      expect(err.getAttribute('role')).toBe('alert')
      expect(screen.getByTestId('composer').contains(err)).toBe(false)
      expect(screen.getByTestId('stop-line').contains(err)).toBe(false)
      expect(
        screen.getByTestId('composer').compareDocumentPosition(err) & Node.DOCUMENT_POSITION_PRECEDING,
      ).toBeTruthy()
      expect(screen.queryByTestId('stopped-strip')).toBeNull()
    })

    it('an ok stop shows the Stopped strip above the box', async () => {
      const c = setup()
      setMessages(c, [msg('agent', 'on it'), msg('owner', 'please do it')])
      working(c)
      open(c)
      act(() => c.session.patch({ busy: true, turn_id: 'turn_1' }))
      await userEvent.click(await screen.findByRole('button', { name: 'Stop your agent' }))
      const strip = await screen.findByTestId('stopped-strip')
      // no live role of its own (it appears already filled, which a screen reader skips): the announcer says it
      expect(strip.getAttribute('role')).toBeNull()
      await waitFor(() => expect(announcerSays()).toEqual(['Stopped Talos. Undo is available']))
      expect(strip.textContent).toContain('Stopped Talos. Your message is kept.')
      expect(within(strip).getByRole('button', { name: 'Undo' })).toBeTruthy()
    })
  })

  // The Mac's own words for a stop. The bridge needs Bun, so they are pinned to its source instead of imported.
  const NOTHING_RAN = 'Nothing was running, so nothing was stopped.'
  const TASKS_GO_ON = 'Background tasks still running · tap Stop again to stop them'

  describe('Stop after the answer is out (#2486)', () => {
    // The answer is in the thread and a long command still runs: Stop ends the command, the agent stays up.
    const answeredRows = () => [msg('owner', 'run the long one'), msg('agent', 'Still working on it')]
    const sdkMain = (c: FakeClient) =>
      c.emit('session.state', {
        state: {
          session_id: 'main-1',
          scope: 'main',
          source: 'hooks',
          capabilities: ['stop'],
          busy: true,
          turn_id: 'sdk_turn',
          turn_thread_id: 'general',
          rate_limits: [],
          surfaces: [],
          at: new Date().toISOString(),
        },
      })
    const answerStop = (c: FakeClient, text: string) => {
      const id = c.sent.find((f) => f.type === 'session.control')?.control_id
      c.emit('session.control.result', { control_id: id as string, ok: true, text, at: new Date().toISOString() })
    }

    it.each([
      ['Stopped.', /^Stopped what was still running/],
      [TASKS_GO_ON, /Background tasks are still running/],
      [NOTHING_RAN, /nothing was stopped/],
    ])('the Mac answers "%s": the strip says no more than that was stopped', async (answer, words) => {
      const c = setup({ mod: 'absent' })
      c.session.mute(true) // the test answers as the Mac
      setMessages(c, answeredRows())
      working(c)
      open(c)
      act(() => sdkMain(c))
      await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
      await waitFor(() => expect(c.sent.filter((f) => f.type === 'session.control')).toHaveLength(1))
      act(() => answerStop(c, answer))
      expect((await screen.findByTestId('stopped-strip')).textContent).toMatch(words)
    })

    const shown = (rows: MessageT[], answer?: string) => {
      const c = setup()
      setMessages(c, rows)
      render(
        <ClientProvider client={c}>
          <MemoryRouter>
            <StoppedStrip threadId="general" />
          </MemoryRouter>
        </ClientProvider>,
      )
      act(() => offerStopped(c, 'general', answer === undefined ? {} : { answer }))
      return screen.getByTestId('stopped-strip').textContent
    }
    // The turn had already ended. Its message was not cut off, so Undo would only send it a second time.
    it.each<[string, () => MessageT[]]>([
      ['the answer is out', answeredRows],
      ['the answer has not reached the app yet', () => [msg('owner', 'run the long one')]],
      ['a newer owner message waits', () => [...answeredRows(), msg('owner', 'and this')]],
      ['the thread is empty', () => []],
    ])('nothing was stopped (%s): the strip says so and offers no Undo', async (_when, rows) => {
      expect(shown(rows(), NOTHING_RAN)).toBe('Nothing was running, so nothing was stopped.')
      expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
      await waitFor(() => expect(announcerSays()).toEqual(['Nothing was running, so nothing was stopped']))
    })
  })

  describe('the Stopped strip', () => {
    const strip = (c: FakeClient) =>
      render(
        <ClientProvider client={c}>
          <MemoryRouter>
            <Routes>
              <Route
                path="*"
                element={
                  <>
                    <StoppedStrip threadId="general" />
                    <textarea aria-label="Message" className="composer-box" />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </ClientProvider>,
      )
    const mine = () => [msg('agent', 'on it'), msg('owner', 'the last one', { attachments: [att], reply_to: 'm_prev' })]

    it('Undo sends the last owner message again with its attachments and reply_to, once', async () => {
      const c = setup()
      setMessages(c, mine())
      strip(c)
      act(() => offerStopped(c, 'general'))
      const undo = screen.getByRole('button', { name: 'Undo' })
      fireEvent.click(undo)
      fireEvent.click(undo)
      await waitFor(() => expect(sentMessages(c)).toHaveLength(1))
      await new Promise((r) => setTimeout(r, 50))
      expect(sentMessages(c)).toHaveLength(1)
      expect(sentMessages(c)[0]).toMatchObject({
        thread_id: 'general',
        text: 'the last one',
        attachments: [att],
        reply_to: 'm_prev',
      })
      expect(screen.queryByTestId('stopped-strip')).toBeNull()
    })

    it.each([
      ['sent', 'Message sent again'],
      ['queued', "Saved. It sends when you're back online."],
      ['held_unpinned', 'Saved. It sends once this device is approved.'],
    ] as const)('Undo says what happened to the resend: %s', async (state, words) => {
      const c = setup()
      setMessages(c, mine())
      vi.spyOn(c, 'sendMessage').mockResolvedValue({ clientMsgId: 'm_again', state })
      strip(c)
      act(() => offerStopped(c, 'general'))
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      await waitFor(() => expect(announcerSays()).toContain(words))
      expect(announcerSays().filter((w) => w !== words && w.startsWith('Message sent'))).toEqual([])
    })

    it('two taps before the re-render send once (the guard, not the unmount)', async () => {
      const c = setup()
      setMessages(c, mine())
      const spy = vi.spyOn(c, 'sendMessage').mockImplementation(() => new Promise(() => {}))
      strip(c)
      act(() => offerStopped(c, 'general'))
      const undo = screen.getByRole('button', { name: 'Undo' })
      act(() => {
        fireEvent.click(undo)
        fireEvent.click(undo)
      })
      expect(spy).toHaveBeenCalledTimes(1)
    })

    const noUndo: Array<[string, (c: FakeClient) => void]> = [
      [
        'the owner message is 3 minutes old',
        (c) => setMessages(c, [msg('agent', 'a'), msg('owner', 'old', { created_at: ago(180_000) })]),
      ],
      [
        'two owner messages came since the last agent row',
        (c) => setMessages(c, [msg('agent', 'a'), msg('owner', 'one'), msg('owner', 'two')]),
      ],
      ['it is a Run', (c) => setMessages(c, [msg('agent', 'a'), msg('owner', 'Run exactly this:\n\n```sh\nls\n```')])],
    ]
    for (const [why, setup_] of noUndo)
      it(`no Undo, and no "Your message is kept", when ${why}`, () => {
        const c = setup()
        setup_(c)
        strip(c)
        act(() => offerStopped(c, 'general'))
        const el = screen.getByTestId('stopped-strip')
        expect(el.textContent).toBe('Stopped Talos.')
        expect(el.textContent).not.toContain('Your message is kept')
        expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
      })

    it('a resend that throws keeps the strip with an alert and no Undo', async () => {
      const c = setup()
      setMessages(c, mine())
      vi.spyOn(c, 'sendMessage').mockRejectedValue(new Error('offline'))
      strip(c)
      act(() => offerStopped(c, 'general'))
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toContain("Couldn't send it again. Your message is still in the thread.")
      expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
      expect(screen.getByTestId('stopped-strip')).toBeTruthy()
    })
  })
})

// #1655: while the bridge reports Main stopped (presence.main), the thread screen says the agent is stopped and offers Start,
// sent as the owner's own signed `agent.recover` (start where the home supports it, else the restart every home has).
describe('stopped banner', () => {
  afterEach(cleanup)

  const mount = (features: string[], main: string | undefined) => {
    const c = setup()
    c.store.setState((s) => ({
      connection: 'online',
      presence: { ...s.presence, bridge_online: true, last_seen: new Date().toISOString(), features, main } as never,
    }))
    renderWith(<Banners />, c)
    return c
  }
  const recoverFrames = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'agent.recover')

  describe('the stopped banner', () => {
    it('says the agent is stopped and Start sends the owner start where the home supports it', async () => {
      const c = mount(['main-control/1'], 'stopped')
      expect((await screen.findByTestId('stopped-banner')).textContent).toContain('Your agent is stopped')
      await userEvent.click(await screen.findByRole('button', { name: 'Start' }))
      await waitFor(() => expect(recoverFrames(c).at(-1)).toMatchObject({ action: 'start', osig: expect.any(String) }))
    })

    it('on a home without main control Start is the restart every home has', async () => {
      const c = mount([], 'stopped')
      await userEvent.click(await screen.findByRole('button', { name: 'Start' }))
      await waitFor(() => expect(recoverFrames(c).at(-1)).toMatchObject({ action: 'restart' }))
    })

    it('a refusal shows its text and the button is usable again', async () => {
      const c = mount(['main-control/1'], 'stopped')
      c.failNextRecoverWith('Main stayed stopped because a newer Stop is standing.')
      await userEvent.click(await screen.findByRole('button', { name: 'Start' }))
      expect(await screen.findByText('Main stayed stopped because a newer Stop is standing.')).toBeTruthy()
      await userEvent.click(await screen.findByRole('button', { name: 'Start' })) // not stuck on "Starting…"
      await waitFor(() => expect(recoverFrames(c)).toHaveLength(2))
    })

    it('shows nothing while Main runs or when the bridge says nothing', async () => {
      mount(['main-control/1'], 'running')
      expect(screen.queryByTestId('stopped-banner')).toBeNull()
      cleanup()
      mount(['main-control/1'], undefined)
      expect(screen.queryByTestId('stopped-banner')).toBeNull()
    })
  })

  describe('the disconnected banner', () => {
    const down = (restart_helper: boolean) => {
      const c = setup()
      c.store.setState((s) => ({
        connection: 'online',
        presence: {
          ...s.presence,
          bridge_online: false,
          last_seen: new Date().toISOString(),
          ...(restart_helper ? { restart_helper } : {}),
        },
      }))
      renderWith(<Banners />, c)
    }
    it('with the Mac on, it says the agent is disconnected and offers a Restart button, never that the Mac is offline', async () => {
      down(true)
      const banner = await screen.findByTestId('mac-banner')
      expect(banner.textContent).toContain('Your agent is disconnected')
      expect(banner.textContent).not.toContain('offline')
      expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy()
    })
    it('with the Mac off, it says so and offers no restart', async () => {
      down(false)
      expect((await screen.findByTestId('mac-banner')).textContent).toContain('offline')
      expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull()
    })
  })
})

// The reply as it is being written, in the timeline's footer (#1720): drawn like a finished agent message with none of its buttons, grown in
// place, above the working line, dropped after 20 s of silence, and not announced as a live region.
describe('live reply row', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })
  beforeEach(() => useLiveReply.getState().clear())

  const mount = (c = setup()) => {
    c.store.setState((s) => ({
      ...s,
      statuses: { general: { thread_id: 'general', state: 'working', since: new Date().toISOString() } },
    }))
    return render(
      <MemoryRouter>
        <ClientProvider client={c}>
          <ThreadFooter threadId="general" />
        </ClientProvider>
      </MemoryRouter>,
    )
  }
  const put = (text: string, key = 'toolu_1') =>
    act(() => useLiveReply.getState().set('general', key, text, Date.now()))

  describe('the live reply row', () => {
    it('shows nothing until a reply is being written; then the text grows in place, above the working line, with no buttons', () => {
      mount()
      expect(screen.queryByTestId('live-reply')).toBeNull()
      put('First paragraph.\n\nSecond')
      const row = screen.getByTestId('live-reply')
      expect(row.textContent).toContain('First paragraph.')
      expect(row.textContent).toContain('Second')
      put('First paragraph.\n\nSecond paragraph, longer.')
      expect(screen.getAllByTestId('live-reply')).toHaveLength(1) // the same row, grown
      expect(row.textContent).toContain('Second paragraph, longer.')
      expect(within(row).queryByRole('button')).toBeNull() // no Copy, Share, Run or Listen while it is written
      expect(row.closest('[aria-live]')).toBeNull() // not a live region
      expect(row.querySelector('[aria-live]')).toBeNull()
      const line = screen.getByTestId('stop-line')
      expect(row.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy() // the working line is below
    })

    it('the working line leaves its room when the answer ends, not when a new connection says it is over', () => {
      const c = setup()
      const idle = { general: { thread_id: 'general', state: 'idle' as const, since: new Date().toISOString() } }
      mount(c)
      act(() => c.store.setState((s) => ({ ...s, statuses: idle })))
      expect(screen.getByTestId('left-room')).toBeTruthy()
      cleanup()
      mount(c)
      act(() => c.store.setState((s) => ({ ...s, statuses: idle, readySeq: (s.readySeq ?? 0) + 1 })))
      expect(screen.queryByTestId('left-room')).toBeNull()
    })

    it('text is data: markup in it is not drawn, and a link in it is not opened', () => {
      mount()
      put('<img src=x onerror=alert(1)> and [a link](https://example.com/)')
      const text = screen.getByTestId('live-reply-text')
      expect(text.querySelector('img')).toBeNull()
      const link = text.querySelector('a')
      const click = new MouseEvent('click', { bubbles: true, cancelable: true })
      link?.dispatchEvent(click)
      expect(click.defaultPrevented).toBe(true)
    })

    it('is dropped after 20 s without an update, and an update keeps it', () => {
      vi.useFakeTimers()
      mount()
      put('Half')
      act(() => void vi.advanceTimersByTime(LIVE_REPLY_STALE_MS - 1))
      expect(screen.getByTestId('live-reply')).toBeTruthy()
      put('Half more') // an update: the 20 s start over
      act(() => void vi.advanceTimersByTime(LIVE_REPLY_STALE_MS - 1))
      expect(screen.getByTestId('live-reply')).toBeTruthy()
      act(() => void vi.advanceTimersByTime(2))
      expect(screen.queryByTestId('live-reply')).toBeNull()
    })
  })
})

describe('live tail', () => {
  describe('tidyTail: no half Markdown mark while a reply is written', () => {
    it.each([
      ['Plan\n\n**Aftern', 'Plan\n\n**Aftern**'],
      ['Plan\n\n**Afternoon:*', 'Plan\n\n**Afternoon:**'],
      ['**Morning:** at 8. **Mid', '**Morning:** at 8. **Mid**'],
      ['Plan\n\n**', 'Plan'],
      ['She said **', 'She said '],
      ['run `git sta', 'run `git sta`'],
      ['use `a ** b` and **c', 'use `a ** b` and **c**'],
      ['- water\n- ', '- water'],
      ['- water\n-', '- water'],
      ['Steps:\n\n1.', 'Steps:'],
      ['Done.\n\n##', 'Done.'],
      ['See [the page](https://exa', 'See the page'],
    ])('%j is drawn as %j', (sofar, drawn) => {
      expect(tidyTail(sofar)).toBe(drawn)
    })
  })
})
