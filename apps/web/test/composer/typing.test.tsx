import { type AgentConfigT, Message, type MessageT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

function stubMedia(matches: (query: string) => boolean) {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: matches(q),
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

// Enter in the message box: a computer sends, a touch keyboard starts a new line, Shift+Enter always starts a new line, and
// Enter that confirms an input-method choice never sends. Help promises the touch and Shift rules.
describe('enter key', () => {
  afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  function pointer(coarse: boolean, finePointerToo = false) {
    stubMedia((q) =>
      q.includes('any-pointer: fine') ? finePointerToo : q.includes('pointer: coarse') ? coarse : false,
    )
  }

  // The box keeps a draft per thread, so every test uses its own thread and none inherits another's words.
  let n = 0
  async function setup(coarse: boolean, finePointerToo = false) {
    pointer(coarse, finePointerToo)
    const client = createFakeClient()
    const send = vi.spyOn(client, 'sendMessage').mockResolvedValue({ clientMsgId: 'x', state: 'sent' })
    render(
      <ClientProvider client={client}>
        <Composer threadId={`general-${++n}`} />
      </ClientProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    await userEvent.type(box, 'some words')
    return { box, send }
  }

  const NEWLINE = '{Shift>}{Enter}{/Shift}'
  it.each([
    ['computer', false, false, '{Enter}', 1, ''],
    ['touch screen with a mouse', true, true, '{Enter}', 1, ''],
    ['touch screen', true, false, '{Enter}', 0, 'some words\n'],
    ['computer with Shift held', false, false, NEWLINE, 0, 'some words\n'],
  ] as const)('Enter on a %s', async (_, coarse, fine, keys, calls, value) => {
    const { box, send } = await setup(coarse, fine)
    expect(box.getAttribute('enterkeyhint')).toBe(coarse && !fine ? 'enter' : 'send')
    await userEvent.keyboard(keys)
    expect(send).toHaveBeenCalledTimes(calls)
    expect(box.value).toBe(value)
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])('Enter during composition %j', async (event) => {
    const { box, send } = await setup(false)
    fireEvent.keyDown(box, { key: 'Enter', ...event })
    expect(send).not.toHaveBeenCalled()
    expect(box.value).toBe('some words')
  })
})

function msg(thread: string, i: number, author: 'owner' | 'agent', text: string, via: string = 'app') {
  return Message.parse({
    id: `m_01JBF3V7Q8K2M4N6P8R0S2T${String(i).padStart(3, '0')}`,
    thread_id: thread,
    seq: i,
    author,
    kind: 'text',
    text,
    via,
    created_at: '2026-10-28T15:00:00.000Z',
  })
}

// #1534: Up in the empty box recalls the last prompt sent, even when this device does not hold it (older rows are asked for first).
// Typed words and a caret off the first line keep their own Up.
describe('history recall older', () => {
  afterEach(() => cleanup())

  const row = (seq: number, author: 'owner' | 'agent', text: string): MessageT => msg('general', seq, author, text)

  // What the Mac holds, oldest first; the device starts with only `held` of it (the newest rows).
  const BACKLOG = [
    row(1, 'owner', 'my last question'),
    ...['one', 'two', 'three', 'four'].map((n, i) => row(i + 2, 'agent', `answer ${n}`)),
  ]

  function setup(held: MessageT[], pageSize = 2) {
    const client = createFakeClient()
    client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: held } }))
    const load = vi.fn(async (_thread: string, before?: number) => {
      const older = BACKLOG.filter((m) => before === undefined || (m.seq as number) < before)
      const page = older.slice(-pageSize)
      client.store.setState((s) => ({
        ...s,
        messages: { ...s.messages, general: [...page, ...(s.messages.general ?? [])] },
      }))
      return { hasMore: older.length > page.length }
    })
    client.loadHistory = load
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <Composer threadId="general" />
        </ClientProvider>
      </StorageProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    box.focus()
    return { box, client, load }
  }

  describe('Up recalls a prompt older than the rows held (#1534)', () => {
    it('words typed while the older rows load are not replaced', async () => {
      const { box, load } = setup([BACKLOG[4] as MessageT])
      let release: () => void = () => {}
      const gate = new Promise<void>((res) => {
        release = res
      })
      const inner = load.getMockImplementation() as (t: string, b?: number) => Promise<{ hasMore: boolean }>
      load.mockImplementation(async (t, b) => {
        await gate
        return inner(t, b)
      })
      await userEvent.keyboard('{ArrowUp}')
      await userEvent.keyboard('typed meanwhile')
      await act(async () => release())
      expect(box.value).toBe('typed meanwhile')
    })
  })
})

// `@` in the box lists the other threads; choosing one writes its name; the sent message shows it as a link.
describe('thread mention', () => {
  afterEach(() => cleanup())

  function client() {
    const c = setup()
    c.store.setState((s) => {
      const base = s.threads[0]
      if (!base || !s.config) throw new Error('the fake client has threads and settings')
      const make = (id: string, name: string, extra: object = {}) => ({ ...base, id, name, kind: 'fixed', ...extra })
      const threads = [
        make('here', 'This one'),
        make('kitchen', 'Kitchen plans'),
        make('tiles', 'Tiles', { parent_id: 'kitchen' }),
        make('old', 'Kitchen 2025', { archived: true }),
      ] as typeof s.threads
      return { ...s, threads, config: { ...s.config, threads } as AgentConfigT }
    })
    return c
  }
  function box(c = client()) {
    const send = vi.spyOn(c, 'sendMessage')
    renderWith(
      <StorageProvider storage={createMemoryStorage()}>
        <Composer threadId="here" />
      </StorageProvider>,
      c,
    )
    const ta = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    return { ta, send }
  }
  const options = () => screen.queryAllByRole('option').map((o) => o.textContent)

  describe('typing @ in the box', () => {
    it('narrows by any part of the name; Enter writes the name in the middle of the words and sends nothing', async () => {
      const { ta, send } = box()
      expect(fireEvent.keyDown(document.body, { key: 'k', metaKey: true })).toBe(true)
      const button = screen.getByLabelText('Attach')
      button.focus()
      expect(fireEvent.keyDown(button, { key: ' ' })).toBe(true)
      expect(document.activeElement).toBe(button)
      button.blur()
      expect(fireEvent.keyDown(document.body, { key: ' ' })).toBe(true)
      await userEvent.keyboard('Compare  today')
      expect(document.activeElement).toBe(ta)
      ta.setSelectionRange(8, 8)
      await userEvent.keyboard('@PLAN')
      expect(options()).toEqual(['Kitchen plans'])
      await userEvent.keyboard('{Enter}')
      expect(ta.value).toBe('Compare @Kitchen plans today')
      expect(ta.selectionStart).toBe('Compare @Kitchen plans '.length)
      expect(options()).toEqual([])
      expect(send).not.toHaveBeenCalled()
    })
  })
})
