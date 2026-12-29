import { type MessageT, newId } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { InboxScreen } from '../../src/features/inbox/InboxScreen.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { resetAnnouncerForTests } from '../../src/lib/announce.ts'
import { ClientProvider, type TalosClient, TalosClientError } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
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
})

const message = (text: string, over: Partial<MessageT> = {}): MessageT => ({
  id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text,
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: '2026-10-28T15:00:00.000Z',
  ...over,
})

// #544: a passage selected inside a message can be quoted: Reply keeps the message id, the excerpt is the passage.
describe('quote selection', () => {
  beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const TEXT = 'Alpha beta. Gamma delta. Alpha beta. Epsilon zeta eta theta.'
  const msg = () => message(TEXT)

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

  const msg = (over: Partial<MessageT> = {}) => message('doomed words', { author: 'owner', ...over })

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
