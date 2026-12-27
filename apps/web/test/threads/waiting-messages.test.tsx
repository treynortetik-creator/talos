// The strip of messages the agent has not read yet (features/threads/WaitingMessages.tsx): what it lists is what the Mac says waits, an edit
// and a withdrawal go to the Mac, and a message the agent took meanwhile is said to be taken and never shown as changed.
import { type MessageT, WAITING_EDIT_FEATURE } from '@talos-app/protocol'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { GONE_WHILE_AWAY } from '../../src/features/composer/useWaitingEdit.ts'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import {
  BUSY_LOOK_MS,
  FIRST_LOOK_MS,
  RETRY_LOOK_MS,
  WaitingMessages,
} from '../../src/features/threads/WaitingMessages.tsx'
import { ALREADY_HAS_IT, useWaitingEditStore } from '../../src/features/threads/waitingEditStore.ts'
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
  it('lists what the Mac says waits, and nothing when nothing does', async () => {
    open(['Book the hotel', 'Pack the boots'])
    await waitFor(() => expect(shown()).toEqual(['Book the hotel', 'Pack the boots']))
    cleanup()
    const { waiting } = open([])
    await waitFor(() => expect(waiting.list).toHaveBeenCalled())
    expect(screen.queryByTestId('waiting-messages')).toBeNull()
  })

  it('withdraws the message whose cross was tapped', async () => {
    const { waiting } = open(['Book the hotel', 'Pack the boots'])
    await waitFor(() => expect(rows()).toHaveLength(2))
    await userEvent.click(within(rows()[1] as HTMLElement).getByRole('button', { name: 'Take back this message' }))
    expect(waiting.withdraw).toHaveBeenCalledWith('general', 'm_w1')
    await waitFor(() => expect(shown()).toEqual(['Book the hotel']))
  })

  const box = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement

  it('edits a waiting message in the message box, and Send changes it on the Mac', async () => {
    const { waiting } = open(['Book the hotel'])
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.click(screen.getByRole('button', { name: 'Edit waiting message' }))
    await waitFor(() => expect(box().value).toBe('Book the hotel'))
    expect(rows()[0]?.textContent).toContain('Editing')
    await userEvent.clear(box())
    await userEvent.type(box(), 'Book the hostel')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(waiting.replace).toHaveBeenCalledWith('general', 'm_w0', 'Book the hostel')
    await waitFor(() => expect(box().value).toBe(''))
    expect(rows()[0]?.textContent).not.toContain('Editing')
  })

  it('cancel leaves the waiting message as it was and empties the box', async () => {
    const { waiting } = open(['Book the hotel'])
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.click(screen.getByRole('button', { name: 'Edit waiting message' }))
    await waitFor(() => expect(box().value).toBe('Book the hotel'))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(box().value).toBe('')
    expect(waiting.replace).not.toHaveBeenCalled()
  })

  it('says so when the agent took the message first, and keeps the words in the box', async () => {
    open(['Book the hotel'], () => ({ items: [], outcome: 'taken' }))
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.click(screen.getByRole('button', { name: 'Edit waiting message' }))
    await waitFor(() => expect(box().value).toBe('Book the hotel'))
    await userEvent.type(box(), ' tonight')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect((await screen.findByRole('alert')).textContent).toBe(ALREADY_HAS_IT)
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
    expect((await screen.findByRole('alert')).textContent).toBe(GONE_WHILE_AWAY)
    await waitFor(() => expect(box().value).toBe('Book the hotel changed'))
    expect(screen.queryByText('Editing')).toBeNull()
    expect(posted).not.toHaveBeenCalled()
    expect(waiting.replace).not.toHaveBeenCalled()
    await waitFor(async () => expect(await storage.get('drafts', 'editing:general')).toBeUndefined())
  })

  it.each(['Cancel', 'Send'])('brings back what the box held before the edit after %s', async (how) => {
    const storage = createMemoryStorage()
    open(['Book the hotel'], undefined, { storage })
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.type(box(), 'half a thought')
    await userEvent.click(pencil())
    await waitFor(() => expect(box().value).toBe('Book the hotel'))
    await userEvent.click(screen.getByRole('button', { name: how }))
    await waitFor(() => expect(box().value).toBe('half a thought'))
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

  it('asks again when a message of this thread is read, and waits a moment before a new one is shown', async () => {
    const { client, waiting, setItems } = open(['Book the hotel'])
    await waitFor(() => expect(rows()).toHaveLength(1))
    setItems([])
    act(() => client.emit('receipt', { message_id: 'm_w0', state: 'seen' } as never))
    await waitFor(() => expect(rows()).toHaveLength(0))
    vi.useFakeTimers()
    const before = waiting.list.mock.calls.length
    act(() => client.emit('receipt', { message_id: 'm_w0', state: 'delivered' } as never))
    act(() => void vi.advanceTimersByTime(FIRST_LOOK_MS - 1))
    expect(waiting.list).toHaveBeenCalledTimes(before)
    act(() => void vi.advanceTimersByTime(1))
    expect(waiting.list).toHaveBeenCalledTimes(before + 1)
  })

  it('is not there for a Mac that cannot change waiting messages', () => {
    const { client, waiting } = open(['Book the hotel'])
    cleanup()
    waiting.list.mockClear()
    client.store.setState((s) => ({ presence: { ...s.presence, features: [] } }))
    renderWith(<WaitingMessages threadId="general" onEdit={() => {}} onCancel={() => {}} />, client)
    expect(waiting.list).not.toHaveBeenCalled()
    expect(screen.queryByTestId('waiting-messages')).toBeNull()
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

  it('ends a resumed edit as done when the message already has the words in the box', async () => {
    const storage = createMemoryStorage()
    open(['Book the hotel'], undefined, { storage })
    await startEdit()
    await userEvent.type(field(), ' changed')
    await waitFor(async () => expect(JSON.stringify(await storage.get('drafts', 'general'))).toContain('changed'))
    cleanup()
    useWaitingEditStore.setState(useWaitingEditStore.getInitialState(), true)
    useComposerStore.setState(useComposerStore.getInitialState(), true)
    const { client } = open(['Book the hotel changed'], undefined, { storage, gone: true })
    client.store.setState((s) => ({
      messages: {
        ...s.messages,
        general: [{ ...msg('m_w0', 'Book the hotel changed'), edited_at: new Date().toISOString() }],
      },
    }))
    await waitFor(async () => expect(await storage.get('drafts', 'editing:general')).toBeUndefined())
    await waitFor(() => expect(field().value).toBe(''))
    expect(screen.queryByText(GONE_WHILE_AWAY)).toBeNull()
  })

  it('puts the words of a taken-back message into the box, after what it holds', async () => {
    open(['Book the hotel'])
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.type(field(), 'half a thought')
    await userEvent.click(cross())
    await waitFor(() => expect(field().value).toBe('half a thought\n\nBook the hotel'))
  })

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

  it('gives the words and the note back when a second try finds the message gone, and only once', async () => {
    let tries = 0
    const { client } = open(['Book the hotel'], () => (tries++ === 0 ? noAnswer() : { items: [], outcome: 'gone' }))
    const refs = [{ kind: 'memory', root_id: 'wiki', path: 'trip.md', sha256: 'a'.repeat(64) }] as MessageT['refs']
    act(() => client.store.setState({ messages: { general: [{ ...msg('m_w0', 'Book the hotel'), refs }] } }))
    await waitFor(() => expect(rows()).toHaveLength(1))
    await userEvent.click(cross())
    await screen.findByRole('alert')
    await userEvent.click(cross())
    await waitFor(() => expect(field().value).toBe('Book the hotel'))
    act(() => client.store.setState((s) => ({ messages: { ...s.messages, general: [takenBackRow()] } })))
    expect(field().value).toBe('Book the hotel')
    expect(useComposerStore.getState().chips.general).toMatchObject([{ memory: refs?.[0] }])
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

describe('a waiting message stands in the strip or in the chat, never in both and never in neither', () => {
  const HOTEL = 'Book the hotel'
  const bubble = () => document.querySelector('[data-msg-id="m_w0"]') !== null
  const inStrip = () => shown().includes(HOTEL)
  /** Watches every change of the page: how often the words stood in both places, or in none. */
  const watch = () => {
    const seen = { both: 0, neither: 0 }
    const look = () => {
      if (bubble() && inStrip()) seen.both++
      if (!bubble() && !inStrip()) seen.neither++
    }
    const o = new MutationObserver(look)
    o.observe(document.body, { subtree: true, childList: true })
    return { seen, stop: () => o.disconnect() }
  }

  it('leaves the chat while it waits, and is a bubble there once the agent has it', async () => {
    const { client, setItems } = open([HOTEL], undefined, { chat: true })
    const w = watch()
    await waitFor(() => expect(inStrip()).toBe(true))
    expect(bubble()).toBe(false)
    expect(screen.queryByText(/No messages yet/)).toBeNull() // the thread is not empty
    setItems([])
    act(() => client.emit('receipt', { message_id: 'm_w0', state: 'seen' }))
    await waitFor(() => expect(bubble()).toBe(true))
    expect(inStrip()).toBe(false)
    w.stop()
    expect(w.seen).toEqual({ both: 0, neither: 0 })
  })

  it('stays in the strip with its words when the Mac goes offline', async () => {
    const { client, waiting } = open([HOTEL], undefined, { chat: true })
    await waitFor(() => expect(inStrip()).toBe(true))
    waiting.list.mockRejectedValue(new Error('offline'))
    act(() => client.setMacOnline(false))
    act(() => client.store.setState((s) => ({ readySeq: (s.readySeq ?? 0) + 1 })))
    await act(async () => {})
    expect(inStrip()).toBe(true)
    expect(bubble()).toBe(false)
  })

  it('is an ordinary bubble where nobody can say that it waits, and when it was not delivered', async () => {
    const { client, waiting } = open([HOTEL], undefined, { chat: true, gone: true })
    await waitFor(() => expect(waiting.list).toHaveBeenCalled())
    expect(bubble()).toBe(true)
    cleanup()
    const second = open([HOTEL], undefined, { chat: true })
    await waitFor(() => expect(inStrip()).toBe(true))
    act(() =>
      second.client.store.setState((s) => ({
        messages: { ...s.messages, general: [{ ...msg('m_w0', HOTEL), receipt: 'not_delivered' }] },
      })),
    )
    expect(bubble()).toBe(true)
    expect(inStrip()).toBe(false)
    expect(client).toBeTruthy()
  })

  it('does not come back as a bubble when it is taken back before the Mac says so to every device', async () => {
    open([HOTEL], undefined, { chat: true })
    await waitFor(() => expect(inStrip()).toBe(true))
    await userEvent.click(screen.getByRole('button', { name: 'Take back this message' }))
    await waitFor(() => expect(inStrip()).toBe(false))
    expect(bubble()).toBe(false)
  })

  it('is a bubble again when the message box goes away', async () => {
    const { client } = open([HOTEL], undefined, { chat: true })
    await waitFor(() => expect(inStrip()).toBe(true))
    cleanup()
    renderWith(<Timeline threadId="general" onOpenItem={() => {}} scrollRef={createRef<HTMLDivElement>()} />, client)
    expect(bubble()).toBe(true)
  })

  it('asks again after a look that got no answer, so a message the agent has does not stay in the strip', async () => {
    const { client, waiting, setItems } = open([HOTEL], undefined, { chat: true })
    await waitFor(() => expect(inStrip()).toBe(true))
    vi.useFakeTimers()
    setItems([])
    waiting.list.mockRejectedValueOnce(new Error('no answer'))
    act(() => client.emit('receipt', { message_id: 'm_w0', state: 'seen' }))
    await act(() => vi.advanceTimersByTimeAsync(1000))
    expect(inStrip()).toBe(true)
    await act(() => vi.advanceTimersByTimeAsync(RETRY_LOOK_MS))
    expect(bubble()).toBe(true)
  })
})

describe('leaving the chat for the strip changes nothing else', () => {
  const bubble = (id: string) => document.querySelector(`[data-msg-id="${id}"]`) !== null
  const both = (thread: string) => (
    <div key={thread}>
      <Timeline threadId={thread} onOpenItem={() => {}} scrollRef={createRef<HTMLDivElement>()} />
      <Composer threadId={thread} />
    </div>
  )

  it('an edited message that was read while another thread was open is in the chat on return', async () => {
    const { client, setItems } = open(['Book the hotel'], undefined, { chat: true })
    await waitFor(() => expect(shown()).toEqual(['Book the hotel']))
    await userEvent.click(screen.getByRole('button', { name: 'Edit waiting message' }))
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    await waitFor(() => expect(box.value).toBe('Book the hotel'))
    await userEvent.type(box, ' now')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(box.value).toBe(''))
    cleanup()
    setItems([])
    renderWith(<StorageProvider storage={createMemoryStorage()}>{both('general')}</StorageProvider>, client)
    await waitFor(() => expect(rows()).toHaveLength(0))
    await act(async () => {})
    expect(rows()).toHaveLength(0)
    expect(bubble('m_w0')).toBe(true)
  })
})

describe('where a message goes is decided when it is sent', () => {
  const bubble = (id: string) => document.querySelector(`[data-msg-id="${id}"]`) !== null
  const start = (state: 'working' | 'idle') => {
    sentAt = {}
    vi.useFakeTimers()
    const at = open([], undefined, { chat: true })
    const status = { thread_id: 'general', state, since: new Date().toISOString() }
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
    const { client, setItems } = start('working')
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

  it('agent free: a bubble from the start, which moves up only when it still waits after about 10 seconds', async () => {
    const { client, setItems } = start('idle')
    await pass(0)
    put(client, 'm_a')
    setItems(['m_a'])
    receipt(client, 'm_a', 'delivered')
    // the agent starts on it: the message stays where it is
    act(() =>
      client.store.setState((s) => ({
        statuses: {
          ...s.statuses,
          general: { thread_id: 'general', state: 'working', since: new Date().toISOString() },
        },
      })),
    )
    await pass(FIRST_LOOK_MS - 1)
    expect(bubble('m_a')).toBe(true)
    expect(rows()).toHaveLength(0)
    await pass(1)
    expect(shown()).toEqual(['Words of m_a'])
    expect(bubble('m_a')).toBe(false)
  })

  it('agent free and quick: the message never enters the strip', async () => {
    const { client } = start('idle')
    await pass(0)
    put(client, 'm_a')
    receipt(client, 'm_a', 'delivered')
    receipt(client, 'm_a', 'seen')
    await pass(FIRST_LOOK_MS * 2)
    expect(rows()).toHaveLength(0)
    expect(bubble('m_a')).toBe(true)
  })

  it('stays in the strip while the Mac does not have it yet, whatever else the Mac answers', async () => {
    const { client, waiting } = start('working')
    await pass(0)
    put(client, 'm_a', 'sent')
    await pass(BUSY_LOOK_MS + RETRY_LOOK_MS * 2)
    expect(waiting.list.mock.calls.length).toBeGreaterThan(1)
    expect(shown()).toEqual(['Words of m_a'])
    expect(bubble('m_a')).toBe(false)
    // and a bubble, with Retry, when it could not be delivered
    put(client, 'm_a', 'not_delivered')
    expect(rows()).toHaveLength(0)
    expect(bubble('m_a')).toBe(true)
  })

  it('one that does not get through is a bubble that says so, and the Mac is not asked for ever', async () => {
    const { client, waiting } = start('working')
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
    await pass(RETRY_LOOK_MS)
    const before = waiting.list.mock.calls.length
    await pass(RETRY_LOOK_MS * 5)
    expect(waiting.list.mock.calls.length).toBe(before)
  })

  it('agent free: a second message, or opening the thread again, does not move the first one up early', async () => {
    const { client, setItems } = start('idle')
    await pass(0)
    put(client, 'm_a', 'delivered')
    setItems(['m_a'])
    cleanup()
    renderWith(
      <StorageProvider storage={createMemoryStorage()}>
        <Timeline threadId="general" onOpenItem={() => {}} scrollRef={createRef<HTMLDivElement>()} />
        <Composer threadId="general" />
      </StorageProvider>,
      client,
    )
    await pass(1000)
    expect(rows()).toHaveLength(0)
    expect(bubble('m_a')).toBe(true)
    await pass(FIRST_LOOK_MS + RETRY_LOOK_MS)
    expect(shown()).toEqual(['Words of m_a'])
  })
})
