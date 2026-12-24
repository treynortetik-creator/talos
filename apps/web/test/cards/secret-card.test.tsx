// The private card for a password or key (SecretCard.tsx, SecretField.tsx, #2464) against the fake Mac (lib/fakeSecret.ts), which seals
// and opens with the real code. Every value here is made up. The words are the spec's; the value must be nowhere but the field until it
// is saved, and then only in the fake Mac's file.
import {
  bindingFrom,
  payloadHash,
  SECRET_CARD_FEATURE,
  SECRET_FIELD_IDLE_MS,
  SECRET_WORDING,
} from '@talos-app/protocol'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { armed, keysTaken, ONLY_IN_SIGHT } from '../helpers/arm.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

const VALUE = 'fake-test-value-0000 $x "q" #c'

afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
  sessionStorage.clear()
})

async function ask(o: Parameters<FakeClient['secret']['raise']>[0] = {}, client: FakeClient = setup()) {
  const card = await client.secret.raise(o)
  renderWith(<LiveCard id={card.id} />, client)
  return { client, card }
}
const field = () => screen.getByTestId('secret-field') as HTMLInputElement
const save = () => screen.getByTestId('secret-save') as HTMLButtonElement
const type = (v = VALUE) => fireEvent.change(field(), { target: { value: v } })
const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms))
const typeAndSave = (v?: string) => {
  type(v)
  fireEvent.click(armed(save()))
}
/** Everything the page keeps or sends that a leak could be in. */
const everywhere = (c: FakeClient) =>
  JSON.stringify([c.store.getState(), c.sent, c.secret.calls, { ...localStorage }, { ...sessionStorage }])

describe('asking', () => {
  it("says what it is in the spec's words, with the agent's reason apart in quotes", async () => {
    await ask()
    expect(screen.getByRole('heading', { name: 'Weather key' })).toBeTruthy()
    expect(screen.getByTestId('secret-reason').textContent).toBe('for your morning brief')
    expect(screen.getByText('General says:', { exact: false })).toBeTruthy()
    expect(screen.getByText('Kept on this Mac. General can read it to use it.')).toBeTruthy()
    expect(screen.getByText('Never enter your Mac, Apple, bank or Talos password here.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'No thanks' })).toBeTruthy()
    expect(save().textContent).toBe('Save')
  })

  it('the two warnings sit between the field and the buttons, so they are read before Save', async () => {
    await ask()
    const before = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
    for (const t of [
      'Kept on this Mac. General can read it to use it.',
      'Never enter your Mac, Apple, bank or Talos password here.',
    ]) {
      const line = screen.getByText(t)
      expect(before(field(), line)).toBe(true)
      expect(before(line, save())).toBe(true)
    }
  })

  it('the field hides what is typed, is not offered to password managers, and its Show button flips it', async () => {
    await ask()
    expect(field().type).toBe('password')
    for (const a of ['autocomplete', 'autocorrect', 'autocapitalize']) expect(field().getAttribute(a)).toBe('off')
    expect(field().getAttribute('spellcheck')).toBe('false')
    expect(field().closest('[data-no-capture]')).toBeTruthy()
    type()
    await userEvent.click(screen.getByTestId('secret-show'))
    expect(field().type).toBe('text')
    expect(field().value).toBe(VALUE)
    await userEvent.click(screen.getByTestId('secret-show'))
    expect(field().type).toBe('password')
  })

  it('Save with nothing typed asks for it and sends nothing, and the card has one filled button', async () => {
    const { client } = await ask()
    fireEvent.click(armed(save()))
    expect((await screen.findByTestId('secret-error')).textContent).toBe('Type or paste it first.')
    expect(client.secret.calls.filter((c) => c.startsWith('give'))).toEqual([])
    const filled = screen.getAllByRole('button').filter((b) => b.className.includes('bg-accent'))
    expect(filled.map((b) => b.textContent)).toEqual(['Save'])
  })

  it('Save takes Enter and Space only in sight', async () => {
    await ask()
    type()
    expect(keysTaken(save())).toEqual(ONLY_IN_SIGHT)
  })

  it('"Where exactly?" shows the real name and the file, and the card says when it replaces one', async () => {
    const client = setup()
    const first = await client.secret.raise()
    renderWith(<LiveCard id={first.id} />, client)
    typeAndSave('first')
    await waitFor(() => expect(screen.getByTestId('secret-ended').textContent).toContain('Saved: Weather key'))
    const second = await client.secret.raise()
    renderWith(<LiveCard id={second.id} />, client)
    expect(screen.getByTestId('secret-replaces').textContent).toMatch(/^Replaces the one saved on [A-Z][a-z]+ \d+\.$/)
    const where = screen.getAllByTestId('secret-where').at(-1) as HTMLElement
    await userEvent.click(where)
    const text = screen.getByTestId('secret-where-text').textContent ?? ''
    expect(text).toContain('WEATHER_API_KEY')
    expect(text).toContain('/Users/alex/.config/talos/app/keys/general/WEATHER_API_KEY')
  })
})

describe('saving', () => {
  it('seals for the card, the fake Mac opens exactly what was typed, the card says Saved, and the value is nowhere else', async () => {
    const { client } = await ask()
    typeAndSave()
    await waitFor(() => expect(screen.getByTestId('secret-ended').textContent).toContain('Saved: Weather key'))
    expect(client.secret.opened()).toBe(VALUE)
    expect(screen.queryByTestId('secret-field')).toBeNull()
    expect(everywhere(client)).not.toContain('fake-test-value-0000')
    expect(everywhere(client)).not.toContain(btoa(VALUE).slice(0, 20))
    expect(document.body.innerHTML).not.toContain('fake-test-value-0000')
  })

  it('a paste with a line end saves without it', async () => {
    const { client } = await ask()
    typeAndSave('abc \n')
    await waitFor(() => expect(client.secret.opened()).toBe('abc '))
  })

  it('Enter in the field saves, like Save', async () => {
    const { client } = await ask()
    type('from-enter')
    armed(null)
    fireEvent.keyDown(field(), { key: 'Enter' })
    await waitFor(() => expect(client.secret.opened()).toBe('from-enter'))
  })

  it('offline: nothing is sent, the value stays in the field, and the card says so', async () => {
    const client = setup({ macOffline: true })
    await ask({}, client)
    typeAndSave()
    await waitFor(() => expect(screen.getByTestId('secret-error').textContent).toBe(SECRET_WORDING.offline))
    expect(field().value).toBe(VALUE)
    expect(client.secret.calls.filter((c) => c.startsWith('give'))).toEqual([])
    expect(client.sent.filter((f) => f.type === 'secret.give')).toEqual([])
  })

  it('a relay that does not carry the frames: the same, nothing sent', async () => {
    const client = setup()
    client.store.setState((s) => ({ ...s, relayFeatures: s.relayFeatures.filter((f) => f !== SECRET_CARD_FEATURE) }))
    await ask({}, client)
    typeAndSave()
    await waitFor(() => expect(screen.getByTestId('secret-error').textContent).toBe(SECRET_WORDING.offline))
    expect(field().value).toBe(VALUE)
  })

  it('an entry the Mac could not read is said in words, and stays so it can be tried again', async () => {
    const { client } = await ask()
    client.secret.next('unreadable')
    typeAndSave()
    await waitFor(() =>
      expect(screen.getByTestId('secret-error').textContent).toBe("Your entry couldn't be read. Try again."),
    )
    expect(field().value).toBe(VALUE)
  })

  it('a failed save says what happened and that the old value is unchanged, and the field is gone', async () => {
    const { client } = await ask()
    client.secret.next('fail')
    typeAndSave()
    await waitFor(() => expect(screen.getByTestId('secret-ended').textContent).toContain('The old value is unchanged.'))
    expect(screen.queryByTestId('secret-field')).toBeNull()
    expect(client.secret.opened()).toBeUndefined()
    expect(everywhere(client)).not.toContain('fake-test-value-0000')
  })
})

describe('not giving it', () => {
  it('No thanks ends the card as Not given and empties the field', async () => {
    const { client } = await ask()
    type()
    await userEvent.click(screen.getByRole('button', { name: 'No thanks' }))
    await waitFor(() => expect(screen.getByTestId('secret-ended').textContent).toContain('Not given'))
    expect(screen.queryByTestId('secret-field')).toBeNull()
    expect(client.sent.some((f) => f.type === 'card.resolve' && f.action === 'kill')).toBe(true)
    expect(client.secret.calls.filter((c) => c.startsWith('give'))).toEqual([])
  })

  it('after a restart the card says so, and nothing can be entered on it', async () => {
    const { client } = await ask()
    act(() => client.secret.restart())
    await waitFor(() =>
      expect(screen.getByTestId('secret-ended').textContent).toContain('Talos restarted. Your agent can ask again.'),
    )
    expect(screen.queryByTestId('secret-field')).toBeNull()
  })

  it('a card that ran out says so', async () => {
    const client = setup()
    const card = await client.secret.raise()
    const late = { ...card, expires_at: '2020-01-01T00:00:00.000Z' }
    late.payload_hash = payloadHash(bindingFrom(late))
    client.store.setState((s) => ({ ...s, cards: s.cards.map((c) => (c.id === card.id ? late : c)) }))
    renderWith(<LiveCard id={card.id} />, client)
    expect(screen.getByTestId('secret-ended').textContent).toContain('This card ran out.')
    expect(screen.queryByTestId('secret-field')).toBeNull()
  })

  it('a card whose words were changed in transit takes no entry', async () => {
    const client = setup()
    const card = await client.secret.raise()
    client.store.setState((s) => ({
      ...s,
      cards: s.cards.map((c) => (c.id === card.id ? { ...c, title: 'Bank password' } : c)),
    }))
    renderWith(<LiveCard id={card.id} />, client)
    expect(screen.queryByTestId('secret-field')).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('could not be checked')
  })
})

describe('the field forgets', () => {
  it('after five quiet minutes it is empty again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await ask()
    type()
    expect(field().value).toBe(VALUE)
    pass(SECRET_FIELD_IDLE_MS - 1000)
    expect(field().value).toBe(VALUE)
    pass(2000)
    expect(field().value).toBe('')
  })

  it('typing again starts the five minutes over', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await ask()
    type('one')
    pass(SECRET_FIELD_IDLE_MS - 1000)
    type('two')
    pass(SECRET_FIELD_IDLE_MS - 1000)
    expect(field().value).toBe('two')
  })

  it('it is emptied when the page is closed or hidden, and leaving the thread keeps nothing', async () => {
    const client = setup()
    const card = await client.secret.raise()
    const view = renderWith(<LiveCard id={card.id} />, client)
    type()
    act(() => void window.dispatchEvent(new Event('pagehide')))
    expect(field().value).toBe('')
    type()
    view.unmount()
    expect(everywhere(client)).not.toContain('fake-test-value-0000')
    expect(document.body.innerHTML).not.toContain('fake-test-value-0000')
  })

  it('a card that is shown again after leaving it starts empty', async () => {
    const client = setup()
    const card = await client.secret.raise()
    const first = renderWith(<LiveCard id={card.id} />, client)
    type()
    first.unmount()
    renderWith(<LiveCard id={card.id} />, client)
    expect(field().value).toBe('')
  })
})

describe('a key pasted into the message box (#2500)', () => {
  it('stays out of the box, the draft and the message; Save privately gives it to the Mac alone', async () => {
    const KEY = ['sk-', 'aB3dE6gH9jK2mN5pQ8rS', 'T3Blbk', 'FJ', 'tU1vW4xY7zA0bC3dE6fG'].join('') // made up
    const client = setup()
    renderWith(<Composer threadId="general" />, client)
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement
    fireEvent.paste(box, { clipboardData: { files: [], getData: () => `Use this one: ${KEY}` } })
    expect(box.value).toBe('')
    expect(screen.queryByText('Save privately')).toBeNull() // a Mac that has not said it takes one
    act(() => client.emit('workers.status', { status: { threads: [], save_key: true } } as never))
    fireEvent.click(screen.getByText('Save privately'))
    fireEvent.click(armed(screen.getByText('Save')))
    await waitFor(() => expect(box.value).toBe('Use this one:\n\nI saved a key called "OpenAI key" privately.'))
    expect(client.secret.opened()).toBe(KEY)
    expect(everywhere(client) + document.body.innerHTML).not.toContain(KEY)
  })
})
