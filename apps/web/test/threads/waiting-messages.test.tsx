// The strip of messages the agent has not read yet (features/threads/WaitingMessages.tsx): what it lists is what the Mac says waits, an edit
// and a withdrawal go to the Mac, and a message the agent took meanwhile is said to be taken and never shown as changed.
import { type MessageT, WAITING_EDIT_FEATURE } from '@talos-app/protocol'
import { act, cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { BUSY_LOOK_MS, FIRST_LOOK_MS } from '../../src/features/threads/WaitingMessages.tsx'
import { useWaitingEditStore } from '../../src/features/threads/waitingEditStore.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import type { WaitingAnswer, WaitingClient } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  useWaitingEditStore.setState(useWaitingEditStore.getInitialState(), true)
  useComposerStore.setState(useComposerStore.getInitialState(), true)
  vi.useRealTimers()
})

const msg = (id: string, text: string): MessageT => ({
  id,
  thread_id: 'general',
  author: 'owner',
  kind: 'text',
  text,
  format: 'plain',
  attachments: [],
  via: 'app',
  receipt: 'delivered',
  // long enough ago that the strip takes it as soon as the Mac names it
  created_at: new Date(Date.now() - 2 * FIRST_LOOK_MS).toISOString(),
})

function open(
  waits: string[],
  change?: () => WaitingAnswer,
  at: { storage?: Storage; thread?: string; gone?: boolean; chat?: boolean } = {},
) {
  const thread = at.thread ?? 'general'
  const client = setup() as FakeClient & { waiting?: WaitingClient }
  let items = at.gone ? [] : waits.map((_, i) => ({ messageId: `m_w${i}`, editable: true }))
  const drop = (id: string): WaitingAnswer => {
    items = items.filter((i) => i.messageId !== id)
    return { items, outcome: 'done' }
  }
  const waiting = {
    list: vi.fn(async () => ({ items })),
    withdraw: vi.fn(async (_t: string, id: string) => change?.() ?? drop(id)),
    replace: vi.fn(async (_t: string, _id: string, _text: string) => change?.() ?? { items, outcome: 'done' as const }),
  }
  Object.assign(client, { waiting })
  client.store.setState((s) => ({
    presence: { ...s.presence, bridge_online: true, features: [...(s.presence.features ?? []), WAITING_EDIT_FEATURE] },
    messages: { ...s.messages, [thread]: waits.map((t, i) => ({ ...msg(`m_w${i}`, t), thread_id: thread })) },
  }))
  const box = (
    <>
      {at.chat && <Timeline threadId={thread} onOpenItem={() => {}} scrollRef={createRef<HTMLDivElement>()} />}
      <Composer threadId={thread} />
    </>
  )
  // its own storage each time: the words a test leaves in the box must not come back in the next one
  renderWith(<StorageProvider storage={at.storage ?? createMemoryStorage()}>{box}</StorageProvider>, client)
  return {
    client,
    waiting,
    setItems: (ids: string[]) => (items = ids.map((messageId) => ({ messageId, editable: true }))),
  }
}
const rows = () => screen.queryAllByTestId('waiting-message')
/** The words of each row, without its buttons. */
const shown = () => rows().map((r) => r.firstElementChild?.textContent)

describe('waiting messages above the message box', () => {
  const box = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement

  it('says so when the agent took the message first, and keeps the words in the box', async () => {
    open(['Book the hotel'], () => ({ items: [], outcome: 'taken' }))
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.click(screen.getByRole('button', { name: 'Edit waiting message' }))
    await waitFor(() => expect(box().value).toBe('Book the hotel'))
    await userEvent.type(box(), ' tonight')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await screen.findByRole('alert')
    expect(box().value).toBe('Book the hotel tonight')
  })

  const pencil = () => screen.getByRole('button', { name: 'Edit waiting message' })
  const send = () => userEvent.click(screen.getByRole('button', { name: 'Send' }))
  /** A reload: the page's memory is gone, the device's storage is not. */
  const reload = () => {
    cleanup()
    useWaitingEditStore.setState(useWaitingEditStore.getInitialState(), true)
    useComposerStore.setState(useComposerStore.getInitialState(), true)
  }
  /** Starts an edit of the first waiting message and waits until the box's words are stored. */
  async function editing(storage: Storage, words: string, thread = 'general') {
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.click(pencil())
    await waitFor(() => expect(box().value).toBe(words))
    await userEvent.type(box(), ' changed')
    await waitFor(async () => expect(await storage.get('drafts', thread)).toBe(`${words} changed`))
  }

  it('resumes an edit after a reload, so Send changes the message and posts no second one', async () => {
    const storage = createMemoryStorage()
    open(['Book the hotel'], undefined, { storage })
    await editing(storage, 'Book the hotel')
    reload()
    const { client, waiting } = open(['Book the hotel'], undefined, { storage })
    const posted = vi.spyOn(client, 'sendMessage')
    await waitFor(() => expect(box().value).toBe('Book the hotel changed'))
    await waitFor(() => expect(rows()[0]?.textContent).toContain('Editing'))
    await send()
    expect(waiting.replace).toHaveBeenCalledWith('general', 'm_w0', 'Book the hotel changed')
    expect(posted).not.toHaveBeenCalled()
    await waitFor(() => expect(box().value).toBe(''))
  })

  it('says when the message of a resumed edit is gone, and keeps the words without sending them', async () => {
    const storage = createMemoryStorage()
    open(['Book the hotel'], undefined, { storage })
    await editing(storage, 'Book the hotel')
    reload()
    const { client, waiting } = open(['Book the hotel'], undefined, { storage, gone: true })
    const posted = vi.spyOn(client, 'sendMessage')
    await screen.findByRole('alert')
    await waitFor(() => expect(box().value).toBe('Book the hotel changed'))
    expect(posted).not.toHaveBeenCalled()
    expect(waiting.replace).not.toHaveBeenCalled()
    await waitFor(async () => expect(await storage.get('drafts', 'editing:general')).toBeUndefined())
  })

  it('keeps each thread its own edit and its own words from before', async () => {
    const storage = createMemoryStorage()
    open(['Book the hotel'], undefined, { storage })
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.type(box(), 'for general')
    await editing(storage, 'Book the hotel')
    reload()
    open(['Pack the boots'], undefined, { storage, thread: 'trip' })
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.type(box(), 'for trip')
    await editing(storage, 'Pack the boots', 'trip')
    reload()
    const general = open(['Book the hotel'], undefined, { storage })
    await waitFor(() => expect(rows()[0]?.textContent).toContain('Editing'))
    await waitFor(() => expect(box().value).toBe('Book the hotel changed'))
    await send()
    expect(general.waiting.replace).toHaveBeenCalledWith('general', 'm_w0', 'Book the hotel changed')
    await waitFor(() => expect(box().value).toBe('for general'))
    reload()
    open(['Pack the boots'], undefined, { storage, thread: 'trip' })
    await waitFor(() => expect(box().value).toBe('Pack the boots changed'))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(box().value).toBe('for trip'))
  })
})

describe('nothing the owner wrote is lost or sent twice', () => {
  const field = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
  const cross = () => screen.getByRole('button', { name: 'Take back this message' })
  const photo = {
    media_id: 'media-1',
    kind: 'image',
    role: 'attachment',
    mime: 'image/jpeg',
    name: 'boots.jpg',
    size: 3,
  }
  const startEdit = async () => {
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.click(screen.getByRole('button', { name: 'Edit waiting message' }))
    await waitFor(() => expect(field().value).toBe('Book the hotel'))
  }

  /** What the Mac writes into the thread when a message was taken back. */
  const takenBackRow = () =>
    ({
      ...msg('m_sys', 'You withdrew a message'),
      author: 'system',
      waiting_change: { message_id: 'm_w0' },
    }) as MessageT
  const noAnswer = (): never => {
    throw new Error('Your Mac did not answer.')
  }

  it.each(['before', 'after'])('gives the words back when the Mac’s row comes %s the lost answer', async (when) => {
    const { client, waiting } = open(['Book the hotel'], noAnswer)
    const row = () =>
      act(() => client.store.setState((s) => ({ messages: { ...s.messages, general: [takenBackRow()] } })))
    if (when === 'before')
      waiting.withdraw.mockImplementation(async () => {
        row()
        return noAnswer()
      })
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.click(cross())
    if (when === 'after') {
      expect(await screen.findByRole('alert')).toBeTruthy()
      expect(field().value).toBe('')
      row()
    }
    await waitFor(() => expect(field().value).toBe('Book the hotel'))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('does not give the words back when the message is only missing here: the agent may still read it', async () => {
    const { client } = open(['Book the hotel'], noAnswer)
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.click(cross())
    await screen.findByRole('alert')
    act(() => client.store.setState((s) => ({ messages: { ...s.messages, general: [] } })))
    expect(field().value).toBe('')
  })

  it('asks before taking back a message with files', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
    const { client, waiting } = open(['Book the hotel'])
    client.store.setState((s) => ({
      messages: {
        ...s.messages,
        general: [{ ...msg('m_w0', 'Book the hotel'), attachments: [photo] as unknown as MessageT['attachments'] }],
      },
    }))
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.click(cross())
    expect(waiting.withdraw).not.toHaveBeenCalled()
    now.mockReturnValue(2000)
    await userEvent.click(screen.getByRole('button', { name: 'Delete this message and its files' }))
    expect(waiting.withdraw).toHaveBeenCalledWith('general', 'm_w0')
    now.mockRestore()
  })

  it('says a photo added during an edit was not sent, and keeps it', async () => {
    open(['Book the hotel'])
    await startEdit()
    const chip = { key: 'p', name: photo.name, state: 'ready' as const, progress: 1, ref: photo as never }
    act(() => useComposerStore.getState().setChips('general', [chip]))
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/photo is still here/)
    expect(useComposerStore.getState().chips.general).toHaveLength(1)
  })
})

describe('where a message goes is decided when it is sent', () => {
  const bubble = (id: string) => document.querySelector(`[data-msg-id="${id}"]`) !== null
  const start = () => {
    sentAt = {}
    vi.useFakeTimers()
    const at = open([], undefined, { chat: true })
    const status = { thread_id: 'general', state: 'working' as const, since: new Date().toISOString() }
    act(() => at.client.store.setState((s) => ({ statuses: { ...s.statuses, general: status } })))
    return at
  }
  let sentAt: Record<string, string> = {}
  const put = (client: FakeClient, id: string, receipt?: MessageT['receipt']) => {
    sentAt[id] ??= new Date().toISOString()
    act(() =>
      client.store.setState((s) => ({
        messages: {
          ...s.messages,
          general: [
            ...(s.messages.general ?? []).filter((m) => m.id !== id),
            { ...msg(id, `Words of ${id}`), receipt: receipt as 'sent', created_at: sentAt[id] as string },
          ],
        },
      })),
    )
  }
  const receipt = (client: FakeClient, id: string, state: 'delivered' | 'seen') => {
    put(client, id, state)
    act(() => client.emit('receipt', { message_id: id, state } as never))
  }
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

  it('agent at work: straight into the strip, and the bubble once the agent has it', async () => {
    const { client, setItems } = start()
    await pass(0)
    put(client, 'm_a')
    expect(shown()).toEqual(['Words of m_a'])
    expect(bubble('m_a')).toBe(false)
    // nothing to change on the Mac before it is there
    expect(screen.getByRole('button', { name: 'Take back this message' })).toHaveProperty('disabled', true)
    setItems(['m_a'])
    receipt(client, 'm_a', 'delivered')
    expect(screen.getByRole('button', { name: 'Take back this message' })).toHaveProperty('disabled', false)
    await pass(BUSY_LOOK_MS + 1)
    expect(shown()).toEqual(['Words of m_a'])
    setItems([])
    receipt(client, 'm_a', 'seen')
    await pass(1000)
    expect(rows()).toHaveLength(0)
    expect(bubble('m_a')).toBe(true)
  })

  it('distinguishes failed delivery from messages waiting for pairing', async () => {
    const { client } = start()
    const meta = createMetaStore()
    cleanup()
    renderWith(
      <MetaProvider store={meta}>
        <StorageProvider storage={createMemoryStorage()}>
          <Timeline threadId="general" onOpenItem={() => {}} scrollRef={createRef<HTMLDivElement>()} />
          <Composer threadId="general" />
        </StorageProvider>
      </MetaProvider>,
      client,
    )
    await pass(0)
    put(client, 'm_a')
    put(client, 'm_b')
    expect(shown()).toEqual(['Words of m_a', 'Words of m_b'])
    act(() => meta.setState({ failed: { m_a: 'retry' }, queuedIds: ['m_a'] }))
    put(client, 'm_b', 'waiting') // held until this device is paired
    expect(rows()).toHaveLength(0)
    expect(screen.getByTestId('send-failed')).toBeTruthy()
    expect(screen.getByTestId('send-waiting-pair')).toBeTruthy()
  })
})
