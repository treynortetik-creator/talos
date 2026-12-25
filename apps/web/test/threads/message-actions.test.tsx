import { type MessageT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { InboxScreen } from '../../src/features/inbox/InboxScreen.tsx'
import { useTerminalSessions } from '../../src/features/terminal/sessions.ts'
import { TerminalScreen } from '../../src/features/terminal/TerminalScreen.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { resetAnnouncerForTests } from '../../src/lib/announce.ts'
import { ClientProvider, type TalosClient, TalosClientError } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { DESKTOP_UA_MARK } from '../../src/lib/native/detect.ts'
import { getShell, installShell } from '../../src/lib/native/shell.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

// Package C (D5, D14): Delete and Edit on a failed row; Copy and Reply on a message (menu from the button, a right-click
// or a long press); Reply is sent as `reply_to` and shows as a quote; code blocks have Copy.
describe('message actions failed rows', () => {
  beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))

  afterEach(() => {
    cleanup()
    resetAnnouncerForTests()
    vi.unstubAllGlobals()
  })

  const msg = (over: Partial<MessageT> = {}): MessageT =>
    ({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
      thread_id: 'general',
      author: 'agent',
      kind: 'text',
      text: 'The venue is booked for Saturday.',
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: '2026-10-28T15:00:00.000Z',
      ...over,
    }) as MessageT

  function mount(m: MessageT, client: TalosClient = setup({}), meta = createMetaStore(), withComposer = false) {
    const view = render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MetaProvider store={meta}>
            <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
            {withComposer && <Composer threadId="general" placeholder="Message" />}
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>,
    )
    return { client, meta, ...view }
  }

  describe('D5 failed rows', () => {
    const failedClient = () => {
      const client = setup({}) as unknown as TalosClient & {
        discardMessage: ReturnType<typeof vi.fn>
        retryMessage: ReturnType<typeof vi.fn>
      }
      client.discardMessage = vi.fn(async () => {})
      client.retryMessage = vi.fn()
      return client
    }
    const owner = (over: Partial<MessageT> = {}) => msg({ author: 'owner', text: 'my long words', ...over })

    it('a Delete that is refused says so, and the next tap clears the line and deletes', async () => {
      const client = failedClient()
      client.discardMessage.mockRejectedValueOnce(new Error('Transaction aborted'))
      const meta = createMetaStore()
      const m = owner()
      meta.setState({ failed: { [m.id]: 'retry' } })
      mount(m, client, meta)
      fireEvent.click(screen.getByTestId('send-failed-delete'))
      expect((await screen.findByRole('alert')).textContent).toBe("Couldn't delete. Try again.")
      fireEvent.click(screen.getByTestId('send-failed-delete'))
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      expect(client.discardMessage).toHaveBeenCalledTimes(2)
    })

    it('a retryable failure offers Retry, Edit and Delete', () => {
      const meta = createMetaStore()
      const m = owner()
      meta.setState({ failed: { [m.id]: 'retry' } })
      mount(m, failedClient(), meta)
      expect(screen.getByRole('button', { name: 'Failed, tap to retry' })).toBeTruthy()
      expect(screen.getByTestId('send-failed-edit')).toBeTruthy()
      expect(screen.getByTestId('send-failed-delete')).toBeTruthy()
    })

    it('a final failure (can never send) still has Edit and Delete', () => {
      const meta = createMetaStore()
      const m = owner()
      meta.setState({ failed: { [m.id]: 'final' } })
      mount(m, failedClient(), meta)
      expect(screen.getByText("Couldn't send this message.")).toBeTruthy()
      expect(screen.getByTestId('send-failed-edit')).toBeTruthy()
      expect(screen.getByTestId('send-failed-delete')).toBeTruthy()
    })

    it('a message that waits for its device to be paired says so, and offers no Edit or Delete (they could not take it back)', () => {
      mount(owner({ receipt: 'waiting' }), failedClient())
      expect(screen.getByTestId('send-waiting-pair').textContent).toMatch(
        /^Waiting until the device that sent this is paired with your (Mac|computer)$/,
      )
      expect(screen.queryByTestId('send-not-delivered')).toBeNull()
      expect(screen.queryByTestId('send-failed-edit')).toBeNull()
      expect(screen.queryByTestId('send-failed-delete')).toBeNull()
      expect(screen.queryByText(/no longer waiting/)).toBeNull()
    })

    it('Delete discards that message', async () => {
      const meta = createMetaStore()
      const m = owner()
      meta.setState({ failed: { [m.id]: 'retry' } })
      const client = failedClient()
      mount(m, client, meta)
      fireEvent.click(screen.getByTestId('send-failed-delete'))
      await waitFor(() => expect(client.discardMessage).toHaveBeenCalledWith(m.id))
    })

    it('Edit discards it and puts the text and files back in the box', async () => {
      const meta = createMetaStore()
      const att = {
        media_id: 'md_a',
        kind: 'file',
        role: 'attachment',
        mime: 'text/plain',
        name: 'a.txt',
        size: 1,
        sha256: '0'.repeat(64),
      }
      const m = owner({ attachments: [att as never] })
      meta.setState({ failed: { [m.id]: 'retry' } })
      const client = failedClient()
      mount(m, client, meta)
      fireEvent.click(screen.getByTestId('send-failed-edit'))
      await waitFor(() => expect(client.discardMessage).toHaveBeenCalledWith(m.id))
      expect(useComposerStore.getState().prefill.general).toEqual({ text: 'my long words', mode: 'append' })
      expect(useComposerStore.getState().chips.general?.[0]).toMatchObject({ name: 'a.txt', state: 'ready' })
    })
  })

  describe('D14 message actions', () => {
    it('Copy puts the message text on the clipboard', async () => {
      const write = vi.fn(async () => {})
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: write } })
      mount(msg())
      fireEvent.click(screen.getByTestId('msg-actions'))
      fireEvent.click(await screen.findByTestId('msg-copy'))
      await waitFor(() => expect(write).toHaveBeenCalledWith('The venue is booked for Saturday.'))
      expect(await screen.findByText('Copied')).toBeTruthy()
    })

    it('a 500 ms touch press opens it; a short tap does not', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        mount(msg())
        const row = screen.getByText('The venue is booked for Saturday.')
        fireEvent.pointerDown(row, { pointerType: 'touch' })
        act(() => void vi.advanceTimersByTime(200))
        fireEvent.pointerUp(row, { pointerType: 'touch' })
        act(() => void vi.advanceTimersByTime(600))
        expect(screen.queryByTestId('msg-reply')).toBeNull()
        fireEvent.pointerDown(row, { pointerType: 'touch' })
        act(() => void vi.advanceTimersByTime(600))
        expect(screen.getByTestId('msg-reply')).toBeTruthy()
      } finally {
        vi.useRealTimers()
      }
    })

    it('Reply shows a bar above the box and the next send carries reply_to', async () => {
      const m = msg()
      const client = setup({})
      const send = vi.spyOn(client, 'sendMessage')
      mount(m, client, createMetaStore(), true)
      fireEvent.click(screen.getByTestId('msg-actions'))
      fireEvent.click(await screen.findByTestId('msg-reply'))
      expect(screen.getByTestId('reply-bar').textContent).toContain('The venue is booked')
      fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'thanks' } })
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      expect(send.mock.calls[0]?.[0]).toMatchObject({ text: 'thanks', replyTo: m.id })
      await waitFor(() => expect(screen.queryByTestId('reply-bar')).toBeNull()) // used once
    })

    it('a message that has reply_to shows what it answers', () => {
      const client = setup({})
      const parent = msg({ id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U4', text: 'Is the room booked?' })
      client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [parent] } }))
      mount(msg({ reply_to: parent.id }), client)
      expect(screen.getByTestId('msg-quote').textContent).toBe('Is the room booked?')
    })

    it('code blocks get a Copy button that copies just the code', async () => {
      const write = vi.fn(async () => {})
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: write } })
      mount(msg({ format: 'markdown', text: 'Run:\n\n```sh\nls -la\n```' }))
      const btn = await screen.findByRole('button', { name: 'Copy code' })
      fireEvent.click(btn)
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
      expect((write.mock.calls[0] as unknown as string[])[0]?.trim()).toBe('ls -la')
    })
  })
})

// A message's Open terminal action in the Mac app: a button that goes to the Terminal screen with that thread's tab picked, even though
// the screen was not open when the button was pressed (a select request from before the screen opened is not for it, so the choice is
// kept as "wanted" until the tab list is there). Only the shell is faked, as in terminal-tabs.test.tsx.
describe('message actions mac', () => {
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
                  element={
                    <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
                  }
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
})

// A one-line preview of a formatted message (the quote above a reply, the reply bar, the thread's activity, the jump banner)
// reads as words, without heading marks or table bars. A plain message keeps every character.
describe('one line previews', () => {
  const HOTELS = '### Hotel comparison\n\n| Hotel | Nightly |\n| --- | --- |\n| Alto | 120 |'
  const AT = '2026-10-28T15:00:00.000Z'

  const msg = (over: Partial<MessageT> = {}): MessageT =>
    ({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
      thread_id: 'general',
      author: 'agent',
      kind: 'text',
      text: HOTELS,
      format: 'markdown',
      attachments: [],
      via: 'app',
      created_at: AT,
      ...over,
    }) as MessageT

  function mount(node: React.ReactNode, stored: MessageT[] = []) {
    const client = setup({})
    client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: stored } }))
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MetaProvider store={createMetaStore()}>{node}</MetaProvider>
        </ClientProvider>
      </StorageProvider>,
    )
  }
  const view = (m: MessageT) => (
    <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
  )

  beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
  afterEach(cleanup)

  describe('one-line previews of a formatted message', () => {
    it('the quote above a reply', () => {
      const parent = msg({ id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U4' })
      mount(view(msg({ text: 'Alto', reply_to: parent.id })), [parent])
      expect(screen.getByTestId('msg-quote').textContent).toBe('Hotel comparison')
    })
  })
})

// #544: a passage selected inside a message can be quoted: Reply keeps the message id, the excerpt is the passage.
describe('quote selection', () => {
  beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const TEXT = 'Alpha beta. Gamma delta. Alpha beta. Epsilon zeta eta theta.'
  const msg = (): MessageT =>
    ({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
      thread_id: 'general',
      author: 'agent',
      kind: 'text',
      text: TEXT,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: '2026-10-28T15:00:00.000Z',
    }) as MessageT

  function mount(withComposer = true) {
    const client = setup({})
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MetaProvider store={createMetaStore()}>
            <MessageView message={msg()} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
            {withComposer && <Composer threadId="general" placeholder="Message" />}
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>,
    )
  }

  function select(str: string) {
    const node = screen.getByText(TEXT).firstChild as Node
    vi.stubGlobal('getSelection', () => ({ isCollapsed: false, anchorNode: node, toString: () => str }))
  }

  describe('quote selection (#544)', () => {
    it('on a phone quotes the selected passage from the menu, not the start of the message, and keeps the reply target', async () => {
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: /coarse|hover: none/.test(q), media: q }))
      mount()
      select('Epsilon zeta eta theta.')
      fireEvent.pointerDown(screen.getByTestId('msg-actions'), { pointerType: 'mouse' })
      fireEvent.click(screen.getByTestId('msg-actions'))
      fireEvent.click(await screen.findByTestId('msg-quote-selection'))
      expect(useComposerStore.getState().replyTo.general).toEqual({
        id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
        author: 'agent',
        excerpt: 'Epsilon zeta eta theta.',
      })
      expect(screen.getByTestId('reply-bar').textContent).toContain('Epsilon zeta')
    })
  })
})

// Package C review round (screens): Edit keeps a draft and a reply, a voice note has no Edit, the inbox box keeps what a
// refused send was carrying.
describe('review pkg c', () => {
  beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
  afterEach(cleanup)

  const msg = (over: Partial<MessageT> = {}): MessageT =>
    ({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
      thread_id: 'general',
      author: 'owner',
      kind: 'text',
      text: 'doomed words',
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: '2026-10-28T15:00:00.000Z',
      ...over,
    }) as MessageT

  function failedClient() {
    const client = setup({}) as unknown as TalosClient & { discardMessage: ReturnType<typeof vi.fn> }
    client.discardMessage = vi.fn(async () => {})
    return client
  }

  function mount(m: MessageT, client: TalosClient, withComposer = false) {
    const meta = createMetaStore()
    meta.setState({ failed: { [m.id]: 'final' } })
    return render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MetaProvider store={meta}>
            <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
            {withComposer && <Composer threadId="general" placeholder="Message" />}
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>,
    )
  }

  describe('Edit on a failed message', () => {
    it('adds the words after a draft that is already in the box instead of replacing it', async () => {
      mount(msg(), failedClient(), true)
      const box = screen.getByLabelText('Message') as HTMLTextAreaElement
      fireEvent.change(box, { target: { value: 'my new draft' } })
      fireEvent.click(screen.getByTestId('send-failed-edit'))
      await waitFor(() => expect(box.value).toContain('doomed words'))
      expect(box.value).toContain('my new draft')
    })

    it('a failed reply comes back as a reply: the quote bar returns with it', async () => {
      const client = failedClient()
      const parent = msg({ id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U4', author: 'agent', text: 'Is the room booked?' })
      client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [parent] } }))
      mount(msg({ reply_to: parent.id }), client, true)
      fireEvent.click(screen.getByTestId('send-failed-edit'))
      await waitFor(() => expect(screen.getByTestId('reply-bar').textContent).toContain('Is the room booked?'))
      expect(useComposerStore.getState().replyTo.general?.id).toBe(parent.id)
    })

    it('a failed voice note offers Delete only: there are no words to take back', () => {
      mount(msg({ kind: 'voice_note', text: undefined, attachments: [] }), failedClient())
      expect(screen.getByTestId('send-failed-delete')).toBeTruthy()
      expect(screen.queryByTestId('send-failed-edit')).toBeNull()
    })
  })

  describe('the inbox box', () => {
    it('keeps the words and says why when the app refuses the message (over 32,000 characters)', async () => {
      const client = setup({ inbox: [makeItem()] })
      vi.spyOn(client, 'sendMessage').mockRejectedValue(new TalosClientError('too_large', 'That message is too long.'))
      renderWith(<InboxScreen />, client)
      const box = screen.getByRole('textbox', { name: 'Ask Talos about your inbox' }) as HTMLInputElement
      await userEvent.type(box, 'a long question')
      await userEvent.click(screen.getByRole('button', { name: 'Send' }))
      expect((await screen.findByTestId('inbox-ask-error')).textContent).toContain('too long')
      expect(box.value).toBe('a long question')
    })
  })
})

// Review of PR #100 (v6 follow-ups), web UI: what the owner SEES when a signed read is refused, and a search hit whose card
// is not in this device's store. Real components on the fake client.
describe('v6fu review', () => {
  const CLOCK_OFF = "This device's clock is off. Set it to automatic date and time, then try again."

  const row = (over: Partial<MessageT> = {}): MessageT => ({
    id: newId('m'),
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: 'hello',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2026-10-28T15:00:00.000Z',
    ...over,
  })

  describe('scroll-back says why it failed (finding 5)', () => {
    it('"Load earlier messages" shows the Mac refusal text, and clears it on the next try', async () => {
      const client = setup()
      let n = 0
      client.loadHistory = async () => {
        n += 1
        if (n === 1) throw new TalosClientError('stale', CLOCK_OFF)
        return { hasMore: true }
      }
      renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
      // A short thread asks for its history on open (the Timeline's own load), so the first, failing ask is that one; the
      // button press below is the retry.
      expect((await screen.findByTestId('older-error')).textContent).toBe(CLOCK_OFF)
      expect(screen.getByRole('button', { name: 'Load earlier messages' })).toBeTruthy() // still retryable
      await userEvent.click(screen.getByRole('button', { name: 'Load earlier messages' }))
      await waitFor(() => expect(screen.queryByTestId('older-error')).toBeNull())
    })
  })

  describe('a search hit for a card that is not in the store (finding 12)', () => {
    const cardRow = (over: Partial<MessageT> = {}) =>
      row({ kind: 'card', card_id: `c_${'0'.repeat(26)}`, text: 'Send the invoice\nTo the venue, $240', ...over })

    it('renders the card heading from the history row, with no action buttons', () => {
      const client = setup()
      renderWith(
        <MessageView message={cardRow()} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />,
        client,
      )
      const el = screen.getByTestId('msg-card-past')
      expect(el.textContent).toContain('Send the invoice')
      expect(el.textContent).toContain('To the venue, $240')
      expect(el.querySelectorAll('button')).toHaveLength(0)
    })
  })
})
