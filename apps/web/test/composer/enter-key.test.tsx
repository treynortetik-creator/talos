// Enter in the message box: a computer sends, a touch keyboard starts a new line, Shift+Enter always starts a new line, and
// Enter that confirms an input-method choice never sends. Help promises the touch and Shift rules.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { type SendShortcut, setSendShortcut } from '../../src/lib/sendShortcut.ts'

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
