// Tap-to-answer buttons under an agent message: which message shows them, what a tap sends, what Other does, and that a choice
// is only ever text.
import type { MessageT } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { answerableChoicesId, resetFailedTaps, shownChoicesId } from '../../src/features/threads/ChoiceButtons.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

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
  it('only the newest non-system message, and only when the agent wrote it', () => {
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

  it('nothing shows until the thread has caught up with the relay, even on a question nobody has answered here', () => {
    const asked = msg()
    expect(shownChoicesId([asked], false)).toBeUndefined()
    expect(shownChoicesId([asked], true)).toBe(asked.id)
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
    fireEvent.click(yes)
    fireEvent.click(yes)
    fireEvent.click(screen.getByRole('button', { name: 'No' }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send).toHaveBeenCalledWith({ threadId: 'general', text: 'Yes', replyTo: m.id })
  })

  it('a send that fails says so and the owner can tap again', async () => {
    const { send } = mount(msg())
    send.mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
    expect((await screen.findByTestId('msg-choice-error')).textContent).toMatch(/Tap it again/)
    send.mockResolvedValueOnce({ clientMsgId: 'm_x', state: 'sent' } as never)
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  })

  it('Other focuses the composer and sets the reply to this message, sending nothing', () => {
    const m = msg()
    const box = document.createElement('div')
    box.setAttribute('data-testid', 'composer')
    box.innerHTML = '<textarea></textarea>'
    document.body.append(box)
    const { send } = mount(m)
    fireEvent.click(screen.getByTestId('msg-choice-other'))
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
    fireEvent.click(screen.getByRole('button', { name: evil }))
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: evil }))
  })
})
