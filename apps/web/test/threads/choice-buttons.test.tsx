// Tap-to-answer buttons under an agent message: which message shows them, what a tap sends, what Other does, and that a choice
// is only ever text.

import { type MessageT, VOICE_FOLLOW_UP_FAILED_TEXT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { answerableChoicesIds, resetFailedTaps, shownChoicesIds } from '../../src/features/threads/ChoiceButtons.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'
import { armed } from '../helpers/arm.ts'

afterEach(() => {
  cleanup()
  resetFailedTaps()
  useComposerStore.setState(useComposerStore.getInitialState(), true)
})

let n = 0
const msg = (over: Partial<MessageT> = {}): MessageT => {
  n += 1
  return {
    id: `m_01JBF3V7Q8K2M4N6P8R0S${String(n).padStart(5, '0')}`,
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: 'Shall I go on?',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2026-11-30T15:00:00.000Z',
    choices: ['Yes', 'No'],
    ...over,
  } as MessageT
}

function mount(m: MessageT, open = true) {
  const client = setup({}) as FakeClient
  const send = vi.spyOn(client, 'sendMessage')
  const ui = (
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MetaProvider store={createMetaStore()}>
          <MessageView
            message={m}
            cards={[]}
            inbox={[]}
            onOpenImage={() => {}}
            onOpenItem={() => {}}
            choicesOpen={open}
          />
        </MetaProvider>
      </ClientProvider>
    </StorageProvider>
  )
  render(ui)
  return { client, send }
}

/** The newest message whose choices may be shown. */
const answerableChoicesId = (messages: readonly MessageT[]) => answerableChoicesIds(messages).at(-1)

describe('which message offers buttons', () => {
  it('the newest non-system message, and only when the agent wrote it', () => {
    const old = msg()
    const asked = msg()
    expect(answerableChoicesId([old, asked])).toBe(asked.id)
    expect(answerableChoicesId([asked, msg({ choices: undefined })])).toBeUndefined()
    expect(answerableChoicesId([asked, msg({ author: 'owner', choices: undefined })])).toBeUndefined()
  })

  it("the question's own spoken audio does not retire its buttons, any other later message does", () => {
    const asked = msg()
    const voice = (replyTo: string) =>
      msg({
        kind: 'file',
        text: undefined,
        choices: undefined,
        reply_to: replyTo,
        attachments: [
          { media_id: 'x_1', kind: 'voice_note', name: 'reply.mp3', mime: 'audio/mpeg', size: 10, role: 'voice_reply' },
        ] as unknown as MessageT['attachments'],
      })
    expect(answerableChoicesId([asked, voice(asked.id)])).toBe(asked.id)
    // audio for some other message still counts as a later message
    expect(answerableChoicesId([asked, voice(msg().id)])).toBeUndefined()
    // a plain file or a later text message retires them as before
    expect(answerableChoicesId([asked, msg({ kind: 'file', choices: undefined, reply_to: asked.id })])).toBeUndefined()
    expect(answerableChoicesId([asked, voice(asked.id), msg({ choices: undefined })])).toBeUndefined()
  })

  it('a system row after the question does not take them away; nothing else does', () => {
    const asked = msg()
    expect(answerableChoicesId([asked, msg({ author: 'system', choices: undefined })])).toBe(asked.id)
    expect(answerableChoicesId([asked, msg({ author: 'hook', kind: 'event', choices: undefined })])).toBeUndefined()
    expect(answerableChoicesId([])).toBeUndefined()
  })

  it('several questions asked in one turn all keep their buttons until each is answered', () => {
    const a = msg()
    const b = msg()
    const c = msg()
    expect(answerableChoicesIds([a, b, c])).toEqual([a.id, b.id, c.id])
    const tapC = msg({ author: 'owner', choices: undefined, reply_to: c.id })
    expect(answerableChoicesIds([a, b, c, tapC])).toEqual([a.id, b.id])
    // a typed answer (no reply_to) or any later agent text retires all of them
    expect(answerableChoicesIds([a, b, c, msg({ author: 'owner', choices: undefined })])).toEqual([])
    expect(answerableChoicesIds([a, b, msg({ choices: undefined })])).toEqual([])
    expect(shownChoicesIds([a, b, c], true)).toEqual([a.id, b.id, c.id])
  })

  it("the agent's reply to a tap does not take the other questions' buttons away", () => {
    const a = msg()
    const b = msg()
    const c = msg()
    const tapC = msg({ author: 'owner', choices: undefined, reply_to: c.id })
    const reply = msg({ choices: undefined })
    expect(answerableChoicesIds([a, b, c, tapC, reply])).toEqual([a.id, b.id])
    expect(answerableChoicesIds([a, b, c, tapC, reply, msg({ choices: undefined })])).toEqual([a.id, b.id])
    // text that is not a reply to a tap still retires them
    expect(answerableChoicesIds([a, b, msg({ choices: undefined }), c])).toEqual([c.id])
  })

  const spoken = (of: MessageT) =>
    msg({
      kind: 'file',
      text: undefined,
      choices: undefined,
      reply_to: of.id,
      attachments: [
        { media_id: 'x_2', kind: 'voice_note', name: 'reply.mp3', mime: 'audio/mpeg', size: 10, role: 'voice_reply' },
      ] as unknown as MessageT['attachments'],
    })
  const tap = (q: MessageT) => msg({ author: 'owner', choices: undefined, reply_to: q.id })

  it('spoken copies that arrive as their own later messages take no buttons away', () => {
    const a = msg()
    const b = msg()
    const c = msg()
    const reply = msg({ choices: undefined })
    // the audio of the reply to a tap
    expect(answerableChoicesIds([a, b, c, tap(c), reply, spoken(reply)])).toEqual([a.id, b.id])
    // all the audio late, after the last question
    expect(answerableChoicesIds([a, b, c, spoken(a), spoken(b), spoken(c)])).toEqual([a.id, b.id, c.id])
    // each audio right after its question
    expect(answerableChoicesIds([a, spoken(a), b, spoken(b), c, spoken(c), tap(c)])).toEqual([a.id, b.id])
    // audio for a message from before the block still retires them
    const before = msg({ choices: undefined })
    const typed = msg({ author: 'owner', choices: undefined })
    expect(answerableChoicesIds([before, typed, a, b, spoken(before)])).toEqual([])
  })

  it('a spoken copy takes away only the buttons of questions before it, never of one asked after it', () => {
    const typed = msg({ author: 'owner', choices: undefined })
    const reply = msg({ choices: undefined })
    const [q0, q1, q2] = [msg(), msg(), msg()]
    expect(answerableChoicesIds([typed, reply, spoken(reply), q1])).toEqual([q1.id])
    expect(answerableChoicesIds([typed, reply, spoken(reply), q1, q2])).toEqual([q1.id, q2.id])
    expect(answerableChoicesIds([typed, reply, q1, spoken(reply), q2])).toEqual([q2.id])
    const ok = msg({ choices: undefined })
    expect(answerableChoicesIds([typed, reply, spoken(reply), q0, tap(q0), ok, q1])).toEqual([q1.id])
  })

  it('the line that says the audio could not be delivered counts as the spoken copy it stands for', () => {
    const [a, b] = [msg(), msg()]
    const failed = (of: MessageT) =>
      msg({ text: VOICE_FOLLOW_UP_FAILED_TEXT, choices: undefined, reply_to: of.id, attachments: [] })
    expect(answerableChoicesIds([a, b, failed(a), failed(b)])).toEqual([a.id, b.id])
    expect(answerableChoicesIds([a, b, failed(msg())])).toEqual([])
  })

  it('an app view opened in reply to a tap takes no buttons away; an app message, or a view with no tap before it, does', () => {
    const [a, c] = [msg(), msg()]
    const view = msg({ author: 'app', kind: 'app', text: undefined, choices: undefined })
    const said = msg({ author: 'app', choices: undefined })
    expect(answerableChoicesIds([a, c, tap(c), view])).toEqual([a.id])
    expect(answerableChoicesIds([a, c, view])).toEqual([])
    expect(answerableChoicesIds([a, c, tap(c), said])).toEqual([])
  })

  it('holds for every short thread: the last question keeps its buttons, and only an unanswered one has any', () => {
    // each step adds one row, given the rows so far
    const last = (rows: MessageT[], ok: (m: MessageT) => boolean) => [...rows].reverse().find(ok)
    const isQ = (m: MessageT) => m.author === 'agent' && !!m.choices
    const isText = (m: MessageT) => m.author === 'agent' && m.kind === 'text'
    const steps: ((rows: MessageT[]) => MessageT | undefined)[] = [
      () => msg(),
      () => msg({ choices: undefined }),
      () => msg({ author: 'owner', choices: undefined }),
      () => msg({ author: 'system', choices: undefined }),
      () => msg({ author: 'hook', kind: 'event', choices: undefined }),
      () => msg({ kind: 'card', text: undefined, choices: undefined }),
      (rows) => ((q) => q && tap(q))(last(rows, isQ)),
      (rows) => ((q) => q && tap(q))(rows.find(isQ)),
      (rows) => ((m) => m && spoken(m))(last(rows, isText)),
      (rows) => ((m) => m && spoken(m))(rows.find(isText)),
    ]
    let seen = 0
    const wrong: string[] = []
    const check = (rows: MessageT[]) => {
      seen += 1
      const ids = answerableChoicesIds(rows)
      const tapped = new Set(rows.filter((m) => m.author === 'owner' && m.reply_to).map((m) => m.reply_to))
      const talk = rows.filter((m) => m.author !== 'system')
      const end = talk.at(-1)
      const bad =
        (end && isQ(end) && !ids.includes(end.id) && 'the newest question lost its buttons') ||
        (ids.some((id) => tapped.has(id)) && 'an answered question kept its buttons') ||
        (end?.author === 'owner' && !end.reply_to && ids.length > 0 && 'a typed message left buttons') ||
        (end && isQ(end) && answerableChoicesIds([...rows, spoken(end)]).join() !== ids.join() && 'own audio') ||
        (ids.join() !== answerableChoicesIds(talk).join() && 'a system row changed something')
      if (bad) wrong.push(`${bad}: ${rows.map((m) => `${m.author}/${m.kind}${m.choices ? '?' : ''}`).join(' ')}`)
    }
    const grow = (rows: MessageT[], left: number) => {
      check(rows)
      if (left === 0) return
      for (const step of steps) {
        const m = step(rows)
        if (m) grow([...rows, m], left - 1)
      }
    }
    grow([], 5)
    expect(wrong.slice(0, 5)).toEqual([])
    expect(seen).toBeGreaterThan(20_000)
  })

  it('the thread draws the buttons of every open question, and keeps the others when one is answered', () => {
    const rows = [msg(), msg(), msg()].map((m, i) => ({ ...m, seq: i + 1 }))
    const [a, b, c] = rows as [MessageT, MessageT, MessageT]
    const client = setup({})
    client.loadHistory = vi.fn(async () => ({ hasMore: false }))
    const show = (general: MessageT[]) =>
      client.store.setState((s) => ({
        ...s,
        messages: { ...s.messages, general },
        readySeq: 1,
        connection: 'online' as const,
      }))
    show(rows)
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <Timeline threadId="general" scrollRef={{ current: null }} onOpenItem={vi.fn()} />
        </MemoryRouter>
      </ClientProvider>,
    )
    const withButtons = () =>
      screen.queryAllByTestId('msg-choices').map((el) => el.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId)
    expect(withButtons()).toEqual([a.id, b.id, c.id])
    act(() => show([...rows, { ...tap(c), seq: 4 }, { ...msg({ choices: undefined }), seq: 5 }]))
    expect(withButtons()).toEqual([a.id, b.id])
  })

  it('a card or a file sent in reply to a tap takes no buttons away', () => {
    const a = msg()
    const b = msg()
    const c = msg()
    const card = msg({ kind: 'card', text: undefined, choices: undefined })
    const file = msg({ kind: 'file', text: undefined, choices: undefined })
    const ok = msg({ choices: undefined })
    expect(answerableChoicesIds([a, b, c, tap(c), ok, card])).toEqual([a.id, b.id])
    expect(answerableChoicesIds([a, b, c, tap(c), file])).toEqual([a.id, b.id])
    expect(answerableChoicesIds([a, b, c, tap(c), card, ok])).toEqual([a.id, b.id])
    // with no tap before it, a card or a file still retires them
    expect(answerableChoicesIds([a, b, c, card])).toEqual([])
    expect(answerableChoicesIds([a, b, c, file])).toEqual([])
  })

  it('a typed message that quotes some other message is a typed answer, not a tap', () => {
    const old = msg({ choices: undefined })
    const q = msg()
    const typed = msg({ author: 'owner', choices: undefined, reply_to: old.id })
    expect(answerableChoicesIds([old, q, typed])).toEqual([])
  })

  it('nothing shows until the thread has caught up with the relay, even on a question nobody has answered here', () => {
    const asked = msg()
    expect(shownChoicesIds([asked], false)).toEqual([])
    expect(shownChoicesIds([asked], true)).toEqual([asked.id])
  })

  it('a message that is not the open one draws no buttons', () => {
    mount(msg(), false)
    expect(screen.queryByTestId('msg-choices')).toBeNull()
  })
})

describe('the buttons', () => {
  it('show the choices then Other, each at least 44 px tall by class', () => {
    mount(msg({ choices: ['Yes', 'No', 'Later'] }))
    const labels = screen.getAllByRole('button', { name: /^(Yes|No|Later|Other)$/ }).map((b) => b.textContent)
    expect(labels).toEqual(['Yes', 'No', 'Later', 'Other'])
    for (const b of screen.getByTestId('msg-choices').querySelectorAll('button'))
      expect(b.className).toContain('min-h-11')
  })

  it('a tap sends exactly the choice, as a reply to that message, once even when tapped twice', async () => {
    const m = msg()
    const { send } = mount(m)
    send.mockImplementation(() => new Promise(() => {})) // still in flight
    const yes = screen.getByRole('button', { name: 'Yes' })
    fireEvent.click(armed(yes))
    fireEvent.click(armed(yes))
    fireEvent.click(armed(screen.getByRole('button', { name: 'No' })))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send).toHaveBeenCalledWith({ threadId: 'general', text: 'Yes', replyTo: m.id })
  })

  it('a send that fails says so and the owner can tap again', async () => {
    const { send } = mount(msg())
    send.mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(armed(screen.getByRole('button', { name: 'Yes' })))
    expect((await screen.findByTestId('msg-choice-error')).textContent).toMatch(/Tap it again/)
    send.mockResolvedValueOnce({ clientMsgId: 'm_x', state: 'sent' } as never)
    fireEvent.click(armed(screen.getByRole('button', { name: 'Yes' })))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  })

  it('Other focuses the composer and sets the reply to this message, sending nothing', () => {
    const m = msg()
    const box = document.createElement('div')
    box.setAttribute('data-testid', 'composer')
    box.innerHTML = '<textarea></textarea>'
    document.body.append(box)
    const { send } = mount(m)
    fireEvent.click(armed(screen.getByTestId('msg-choice-other')))
    expect(document.activeElement).toBe(box.querySelector('textarea'))
    expect(useComposerStore.getState().replyTo.general).toMatchObject({ id: m.id, author: 'agent' })
    expect(send).not.toHaveBeenCalled()
    box.remove()
  })

  it('a choice is drawn and sent as plain text, never a link or markup', () => {
    const evil = '[x](javascript:alert(1))'
    const { send } = mount(msg({ choices: [evil, '<img src=x onerror=alert(1)>'] }))
    const box = screen.getByTestId('msg-choices')
    expect(box.querySelector('a, img')).toBeNull()
    expect(screen.getByRole('button', { name: evil }).textContent).toBe(evil)
    fireEvent.click(armed(screen.getByRole('button', { name: evil })))
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: evil }))
  })
})
