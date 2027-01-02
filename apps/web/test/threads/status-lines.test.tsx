import type { AttachmentRefT, MessageT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLiveReply } from '../../src/features/threads/liveReply.ts'
import { offerStopped, StoppedStrip } from '../../src/features/threads/StoppedStrip.tsx'
import { ThreadBanner } from '../../src/features/threads/ThreadBanner.tsx'
import { ThreadFooter } from '../../src/features/threads/ThreadFooter.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { resetAnnouncerForTests } from '../../src/lib/announce.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { ToastProvider, ToastViewport } from '../../src/ui/toast.tsx'
import { LocationProbe, renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  resetAnnouncerForTests()
  vi.useRealTimers()
})

const iso = () => new Date().toISOString()
let n = 0
const message = (thread_id: string, author: MessageT['author'], text: string, over: Partial<MessageT> = {}): MessageT =>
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

function GoResearch() {
  const nav = useNavigate()
  return (
    <button type="button" data-testid="go-research" onClick={() => nav('/t/research')}>
      go
    </button>
  )
}

// D15 working row + Stop, D18 the jump banner.
describe('status awareness', () => {
  // jsdom has no pointer capture; Radix Toast's swipe handler calls it on press.
  for (const k of ['hasPointerCapture', 'setPointerCapture', 'releasePointerCapture'] as const)
    (Element.prototype as unknown as Record<string, unknown>)[k] ??= () => false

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

  it('announces work and replies in a dedicated thread without offering Stop for the main session', () => {
    vi.useFakeTimers()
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
    openThread(client, 'build')
    act(() => client.session.patch({ busy: true, turn_id: 'turn_main' }))
    const own = (answers?: string) => {
      const turn = { busy: true, turn_id: 'turn_own', ...(answers ? { turn_thread_id: answers } : {}) }
      act(() => client.session.patch({ ...turn, scope: { thread_id: 'build' } }))
    }
    own() // a schedule's turn: nobody wrote here
    expect(screen.queryByTestId('working-row')).toBeNull()
    own('build')
    screen.getByTestId('working-row')
    act(() => void vi.advanceTimersByTime(300))
    const speech = () => document.getElementById('talos-announcer')?.textContent
    expect(speech()).toContain('is working')
    const reply = { message: message('build', 'agent', 'All done') }
    act(() => client.emit('reply', reply))
    act(() => void vi.advanceTimersByTime(300))
    expect(speech()).toContain('All done')
    act(() => void vi.advanceTimersByTime(7100))
    act(() => client.emit('reply', reply))
    act(() => void vi.advanceTimersByTime(300))
    expect(speech()).toBe('')
    expect(screen.queryByRole('button', { name: 'Stop your agent' })).toBeNull()
  })

  function shell(client: FakeClient, route: string) {
    return render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[route]}>
          <ToastProvider swipeDirection="up">
            <ThreadBanner />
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

  it('no banner for a thread set to Off or Needs you only', async () => {
    const client = setup()
    thread(client, 'quiet', 'Quiet')
    thread(client, 'strict', 'Strict')
    thread(client, 'loud', 'Loud')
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
    land(client, message('loud', 'agent', 'some **news**', { format: 'markdown' }))
    land(client, message('quiet', 'agent', 'shh'))
    land(client, message('strict', 'agent', 'not a card'))
    expect((await screen.findByTestId('thread-banner')).textContent).toBe('Loudsome news')
  })
})

// Option B (owner, 2026-11-20): Stop is a pill on a working line under the newest message, not a button in the message box.
describe('stop line', () => {
  const att: AttachmentRefT = {
    media_id: 'a_1',
    kind: 'image',
    role: 'attachment',
    mime: 'image/png',
    name: 'a.png',
    size: 3,
    sha256: '0'.repeat(64),
  }
  const setMessages = (c: FakeClient, list: MessageT[]) =>
    c.store.setState((s) => ({ ...s, messages: { ...s.messages, general: list } }))
  const sentMessages = (c: FakeClient) => c.sent.filter((f) => f.type === 'message')

  const strip = (c: FakeClient) =>
    render(
      <ClientProvider client={c}>
        <MemoryRouter>
          <StoppedStrip threadId="general" />
          <textarea aria-label="Message" className="composer-box" />
        </MemoryRouter>
      </ClientProvider>,
    )
  const mine = () => [
    message('general', 'agent', 'on it', { seq: 101 }),
    message('general', 'owner', 'the last one', { seq: 102, attachments: [att], reply_to: 'm_prev' }),
  ]

  it('Undo sends the last owner message again with its attachments and reply_to, once', async () => {
    const c = setup()
    setMessages(c, mine())
    strip(c)
    act(() => offerStopped(c, 'general'))
    const undo = screen.getByRole('button', { name: 'Undo' })
    act(() => {
      fireEvent.click(undo)
      fireEvent.click(undo)
    })
    await waitFor(() => expect(sentMessages(c)).toHaveLength(1))
    expect(sentMessages(c)[0]).toMatchObject({
      thread_id: 'general',
      text: 'the last one',
      attachments: [att],
      reply_to: 'm_prev',
    })
    expect(screen.queryByTestId('stopped-strip')).toBeNull()
  })
})
// The reply as it is being written, in the timeline's footer (#1720): drawn like a finished agent message with none of its buttons, grown in
// place, above the working line, dropped after 20 s of silence, and not announced as a live region.
describe('live reply row', () => {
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

  it('text is data: markup in it is not drawn, and a link in it is not opened', () => {
    mount()
    put('<img src=x onerror=alert(1)> and [a link](https://example.com/)')
    const text = screen.getByTestId('live-reply-text')
    expect(text.closest('[aria-live], [role=status], [role=log]')).toBeNull()
    expect(text.querySelector('img')).toBeNull()
    const link = text.querySelector('a')
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    expect(link?.tabIndex).toBe(-1)
    link?.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
  })
})
