// Enter in the message box: a computer sends, a touch keyboard starts a new line, Shift+Enter always starts a new line, and
// Enter that confirms an input-method choice never sends. Help promises the touch and Shift rules.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(() => {
  cleanup()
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

  it.each([
    { coarse: false, keys: '{Shift>}{Enter}{/Shift}' },
    { coarse: true, keys: '{Enter}' },
  ])('keeps a newline with slash suggestions open ($keys, coarse=$coarse)', async ({ coarse, keys }) => {
    const { box, send } = await setup(coarse)
    await userEvent.clear(box)
    await userEvent.type(box, '/comp')
    expect(screen.getByRole('listbox', { name: 'Commands' })).toBeTruthy()
    await userEvent.keyboard(keys)
    expect(box.value).toBe('/comp\n')
    expect(send).not.toHaveBeenCalled()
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

it('lets Safari confirm IME text with the Commands list open', async () => {
  const { getSessionController } = await import('../../src/features/session/store.ts')
  pointer(false)
  const client = createFakeClient()
  const run = vi.spyOn(getSessionController(client), 'runPalette')
  render(
    <ClientProvider client={client}>
      <Composer threadId="ime-test" />
    </ClientProvider>,
  )
  const box = screen.getByLabelText('Message')
  await userEvent.type(box, '/comp')
  expect(screen.getByRole('listbox', { name: 'Commands' })).toBeTruthy()
  const allowed = fireEvent.keyDown(box, { key: 'Enter', keyCode: 229, isComposing: false })
  expect.soft(allowed).toBe(true)
  expect(run).not.toHaveBeenCalled()
})
