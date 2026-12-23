// Tap-to-answer buttons under an agent message: which message shows them, what a tap sends, what Other does, and that a choice
// is only ever text.

import type { MessageT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { answerableChoicesIds, resetFailedTaps } from '../../src/features/threads/ChoiceButtons.tsx'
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

describe('which message offers buttons', () => {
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
})

describe('the buttons', () => {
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
