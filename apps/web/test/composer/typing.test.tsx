import { type AgentConfigT, Message, type MessageT } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { TimelineScrollProvider } from '../../src/features/threads/timelineScroll.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import * as shell from '../../src/lib/native/shell.ts'
import { type SendShortcut, setSendShortcut } from '../../src/lib/sendShortcut.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

// Enter in the message box: a computer sends, a touch keyboard starts a new line, Shift+Enter always starts a new line, and
// Enter that confirms an input-method choice never sends. Help promises the touch and Shift rules.
describe('enter key', () => {
  afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  function pointer(coarse: boolean, finePointerToo = false) {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('any-pointer: fine') ? finePointerToo : q.includes('pointer: coarse') ? coarse : false,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    }))
    if (typeof window !== 'undefined') window.matchMedia = globalThis.matchMedia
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

  describe('Enter in the message box', () => {
    it('sends on a computer', async () => {
      const { box, send } = await setup(false)
      await userEvent.keyboard('{Enter}')
      expect(send).toHaveBeenCalledTimes(1)
      expect(box.value).toBe('')
    })

    it('sends on a computer whose primary pointer reports coarse (a VM or remote desktop) but has a mouse (#1319)', async () => {
      const { box, send } = await setup(true, true)
      await userEvent.keyboard('{Enter}')
      expect(send).toHaveBeenCalledTimes(1)
      expect(box.value).toBe('')
    })

    it('does not send on a touch screen: the text stays and Enter adds a new line', async () => {
      const { box, send } = await setup(true)
      await userEvent.keyboard('{Enter}')
      expect(send).not.toHaveBeenCalled()
      expect(box.value).toBe('some words\n')
    })

    it('does not send with Shift held, on a computer', async () => {
      const { box, send } = await setup(false)
      await userEvent.keyboard('{Shift>}{Enter}{/Shift}')
      expect(send).not.toHaveBeenCalled()
      expect(box.value).toBe('some words\n')
    })

    it('does not send while an input method is composing', async () => {
      const { box, send } = await setup(false)
      fireEvent.keyDown(box, { key: 'Enter', isComposing: true })
      expect(send).not.toHaveBeenCalled()
      expect(box.value).toBe('some words')
    })

    it('does not send on the Enter an input method reports as keyCode 229 (Safari ends a composition that way)', async () => {
      const { box, send } = await setup(false)
      fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 })
      expect(send).not.toHaveBeenCalled()
      expect(box.value).toBe('some words')
    })
  })

  const NEWLINE = '{Shift>}{Enter}{/Shift}'
  const COMMAND_ENTER = '{Meta>}{Enter}{/Meta}'

  describe('the "Send messages with" setting', () => {
    // which key, on a message of one line or two, sends or starts a new line
    it.each<[SendShortcut, 'one' | 'two', string, 'sends' | 'new line']>([
      ['enter', 'one', '{Enter}', 'sends'],
      ['enter', 'two', '{Enter}', 'sends'],
      ['enter', 'two', COMMAND_ENTER, 'sends'],
      ['mod-enter-multiline', 'one', '{Enter}', 'sends'],
      ['mod-enter-multiline', 'two', '{Enter}', 'new line'],
      ['mod-enter-multiline', 'two', COMMAND_ENTER, 'sends'],
      ['mod-enter', 'one', '{Enter}', 'new line'],
      ['mod-enter', 'two', '{Enter}', 'new line'],
      ['mod-enter', 'one', COMMAND_ENTER, 'sends'],
      ['mod-enter', 'one', '{Control>}{Enter}{/Control}', 'sends'],
    ])('%s, %s line(s), %s: %s', async (mode, lines, keys, expected) => {
      setSendShortcut(mode)
      const { box, send } = await setup(false)
      if (lines === 'two') await userEvent.keyboard(`${NEWLINE}more`)
      const before = box.value
      await userEvent.keyboard(keys)
      expect(send).toHaveBeenCalledTimes(expected === 'sends' ? 1 : 0)
      expect(box.value).toBe(expected === 'sends' ? '' : `${before}\n`)
    })
  })
})

// Up and Down in the box walk the owner's own sent prompts of this thread (T3 Code's composer history). Only from an
// empty box or while walking; multi-line text keeps its caret movement; an input-method key and an open `/` list are left alone.
describe('history recall', () => {
  afterEach(() => cleanup())

  let n = 0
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
  function setup(rows: Array<[number, 'owner' | 'agent', string, string?]>, otherThread = true) {
    const thread = `hist_${++n}`
    const client = createFakeClient()
    client.store.setState((s) => ({
      ...s,
      messages: {
        ...s.messages,
        [thread]: rows.map(([i, a, t, v]) => msg(thread, i, a, t, v)),
        ...(otherThread ? { [`other_${n}`]: [msg(`other_${n}`, 90, 'owner', 'elsewhere')] } : {}),
      },
    }))
    render(
      <ClientProvider client={client}>
        <Composer threadId={thread} />
      </ClientProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    box.focus()
    return { box, client, thread }
  }

  describe('prompt history in the box', () => {
    it('Up from the empty box recalls the newest own prompt, Up again an older one, Down walks back to the empty draft', async () => {
      const { box } = setup([
        [1, 'owner', 'first'],
        [2, 'agent', 'agent words'],
        [3, 'owner', 'second'],
        [4, 'owner', 'shared note', 'share'],
      ])
      await userEvent.keyboard('{ArrowUp}')
      expect(box.value).toBe('second')
      await userEvent.keyboard('{ArrowUp}')
      expect(box.value).toBe('first')
      await userEvent.keyboard('{ArrowUp}')
      expect(box.value).toBe('first')
      await userEvent.keyboard('{ArrowDown}')
      expect(box.value).toBe('second')
      await userEvent.keyboard('{ArrowDown}')
      expect(box.value).toBe('')
    })

    it('leaves a box with typed words alone', async () => {
      const { box } = setup([[1, 'owner', 'old']])
      await userEvent.type(box, 'typed')
      await userEvent.keyboard('{ArrowUp}')
      expect(box.value).toBe('typed')
    })
  })
})

// #1534: Up in the empty box recalls the last prompt the owner sent, also when that prompt is not among the rows this
// device holds (a busy General thread keeps only its newest rows; a device that just opened has none): the older rows
// are asked for first. Typed words and a caret that is not on the first line still keep their own Up.
describe('history recall older', () => {
  afterEach(() => cleanup())

  const row = (seq: number, author: 'owner' | 'agent', text: string): MessageT =>
    Message.parse({
      id: `m_01JBF3V7Q8K2M4N6P8R0S2T${String(seq).padStart(3, '0')}`,
      thread_id: 'general',
      seq,
      author,
      kind: 'text',
      text,
      via: 'app',
      created_at: '2026-10-28T15:00:00.000Z',
    })

  // What the Mac holds, oldest first; the device starts with only `held` of it (the newest rows).
  const BACKLOG = [
    row(1, 'owner', 'my last question'),
    row(2, 'agent', 'answer one'),
    row(3, 'agent', 'answer two'),
    row(4, 'agent', 'answer three'),
    row(5, 'agent', 'answer four'),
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
    it('asks for older rows until it finds the last prompt, shows it and puts the caret at its end', async () => {
      const { box, load } = setup([BACKLOG[3] as MessageT, BACKLOG[4] as MessageT])
      await userEvent.keyboard('{ArrowUp}')
      await waitFor(() => expect(box.value).toBe('my last question'))
      expect(box.selectionStart).toBe('my last question'.length)
      expect(box.selectionEnd).toBe('my last question'.length)
      expect(load).toHaveBeenCalledTimes(2) // the first page held no prompt of the owner
    })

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
      release()
      await new Promise((r) => setTimeout(r, 50))
      expect(box.value).toBe('typed meanwhile')
    })
  })
})

// #1624: macOS turned pasted quotes, dashes and dots curly in the Mac app's message box, which broke commands and tables.
// WebKit makes those swaps itself, and skips a box whose spellcheck is off (Editor::markAllMisspellingsAndBadGrammarInRanges).
// jsdom has no text checker, so this pins the switch WebKit reads; the swap itself only happens on a real Mac.
describe('mac no smart punctuation', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  const messageBox = () => {
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={setup({})}>
          <Composer threadId="general" placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )
    return screen.getByLabelText('Message')
  }

  describe('#1624 the message box and macOS smart punctuation', () => {
    it('has the text checker off in the Mac app, so pasted quotes, dashes and dots stay as they were', () => {
      vi.spyOn(shell, 'getShell').mockReturnValue({} as shell.Shell)
      expect(messageBox().getAttribute('spellcheck')).toBe('false')
    })
  })
})

// Page Up/Down in the message box scroll the conversation; Home/End do so only when the caret is already at the start/end
// of the box (#1728).
describe('page scroll 1728', () => {
  afterEach(cleanup)

  let n = 0
  function setup(reduced = false) {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: reduced && q.includes('prefers-reduced-motion'),
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    }))
    window.matchMedia = globalThis.matchMedia
    const scroller = document.createElement('div')
    Object.defineProperty(scroller, 'clientHeight', { value: 500 })
    Object.defineProperty(scroller, 'scrollHeight', { value: 3000 })
    scroller.scrollTop = 1000
    const scrollTo = vi.fn()
    scroller.scrollTo = scrollTo as never
    const ref = createRef<HTMLDivElement>()
    ;(ref as { current: HTMLDivElement }).current = scroller
    render(
      <ClientProvider client={createFakeClient()}>
        <TimelineScrollProvider value={ref}>
          <Composer threadId={`page-scroll-${++n}`} />
        </TimelineScrollProvider>
      </ClientProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    return { box, scrollTo, scroller }
  }

  describe('Page keys in the message box', () => {
    it('Page Up and Page Down scroll the conversation by about a page and keep the caret', async () => {
      const { box, scrollTo, scroller } = setup()
      await userEvent.type(box, 'hello')
      expect(fireEvent.keyDown(box, { key: 'PageUp' })).toBe(false)
      expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 1000 - 450, behavior: 'smooth' }))
      scroller.dispatchEvent(new Event('scrollend')) // the first scroll is over; the next press steps from where it stands
      fireEvent.keyDown(box, { key: 'PageDown' })
      expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 1000 + 450 }))
    })
  })
})

// #922: a text paste goes through the browser's editing command so Undo can restore what it replaced.
describe('paste undo', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  const mount = () =>
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={setup({})}>
          <Composer threadId="general" placeholder="Message" />
        </ClientProvider>
      </StorageProvider>,
    )

  const pasteInto = (ta: HTMLTextAreaElement, text: string) =>
    fireEvent.paste(ta, { clipboardData: { files: [], getData: (t: string) => (t === 'text/plain' ? text : '') } })

  describe('#922 paste keeps Undo', () => {
    it('inserts via execCommand insertText, not a silent value write', () => {
      const exec = vi.fn((_c: string, _u?: boolean, v?: string) => {
        const ta = document.activeElement as HTMLTextAreaElement
        ta.setRangeText(v ?? '', ta.selectionStart, ta.selectionEnd, 'end')
        fireEvent.input(ta)
        return true
      })
      Object.defineProperty(document, 'execCommand', { value: exec, configurable: true, writable: true })
      mount()
      const ta = screen.getByLabelText('Message') as HTMLTextAreaElement
      fireEvent.change(ta, { target: { value: 'Keep this draft' } })
      ta.focus()
      ta.select()
      pasteInto(ta, 'Meeting notes')
      expect(exec).toHaveBeenCalledWith('insertText', false, 'Meeting notes')
      expect(ta.value).toBe('Meeting notes')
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
    ta.focus()
    return { ta, send }
  }
  const options = () => screen.queryAllByRole('option').map((o) => o.textContent)

  describe('typing @ in the box', () => {
    it('narrows by any part of the name; Enter writes the name in the middle of the words and sends nothing', async () => {
      const { ta, send } = box()
      await userEvent.keyboard('Compare  today')
      ta.setSelectionRange(8, 8)
      await userEvent.keyboard('@PLAN')
      expect(options()).toEqual(['Kitchen plans'])
      await userEvent.keyboard('{Enter}')
      expect(ta.value).toBe('Compare @Kitchen plans today')
      expect(ta.selectionStart).toBe('Compare @Kitchen plans '.length)
      expect(options()).toEqual([])
      expect(send).not.toHaveBeenCalled()
    })
    it('a tap chooses; arrows move; Esc closes the list and keeps the words', async () => {
      const { ta } = box()
      await userEvent.keyboard('@{ArrowDown}{Enter}')
      expect(ta.value).toBe('@Tiles ')
      await userEvent.keyboard('@')
      await userEvent.click(screen.getByRole('option', { name: /^Kitchen plans/ }))
      expect(ta.value).toBe('@Tiles @Kitchen plans ')
      await userEvent.keyboard('@ti')
      expect(options()).toEqual(['TilesIn Kitchen plans'])
      await userEvent.keyboard('{Escape}')
      expect(options()).toEqual([])
      expect(ta.value).toBe('@Tiles @Kitchen plans @ti')
    })
  })

  describe('the sent message', () => {
    const show = (text: string, author: 'owner' | 'agent' = 'owner') => {
      const m = Message.parse({
        id: 'm_01JBF3V7Q8K2M4N6P8R0S2T001',
        thread_id: 'here',
        author,
        kind: 'text',
        text,
        created_at: '2026-10-28T15:00:00.000Z',
      })
      renderWith(
        <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />,
        client(),
      )
    }
    it('shows the thread as a link that opens it, and keeps the rest of the words', async () => {
      show('Compare @Kitchen plans today')
      const link = screen.getByRole('link', { name: '@Kitchen plans' })
      expect(link.parentElement?.textContent).toBe('Compare @Kitchen plans today')
      await userEvent.click(link)
      expect(screen.getByTestId('location').textContent).toBe('/t/kitchen')
    })
    it('makes no link in words the owner did not write', () => {
      show('See @Kitchen plans', 'agent')
      expect(screen.queryByRole('link')).toBeNull()
    })
  })
})
