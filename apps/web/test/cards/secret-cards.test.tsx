import {
  bindingFrom,
  payloadHash,
  SECRET_CARD_FEATURE,
  SECRET_FIELD_IDLE_MS,
  SECRET_VALUE_MAX_BYTES,
  SECRET_WORDING,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { armed, keysTaken, ONLY_IN_SIGHT } from '../helpers/arm.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

// The private card for a password or key (SecretCard.tsx, SecretField.tsx, #2464) against the fake Mac (lib/fakeSecret.ts), which seals
// and opens with the real code. Every value here is made up. The words are the spec's; the value must be nowhere but the field until it
// is saved, and then only in the fake Mac's file.
describe('secret card', () => {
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
      await waitFor(() =>
        expect(screen.getByTestId('secret-ended').textContent).toContain('The old value is unchanged.'),
      )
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
})

// A key that is several lines (a PEM-like block) goes through the hidden field exactly as pasted (SecretField.tsx, #2464 review): the
// line breaks inside stay, only the one final line end is dropped, and a value that is too long is refused in words, never cut.
// Every value is made up.
describe('secret multiline', () => {
  const BLOCK = [
    '-----BEGIN FAKE TEST KEY-----',
    'ZmFrZS10ZXN0LWtleS1ub3QtcmVhbA==',
    'bW9yZS1mYWtlLWRhdGEtMDAwMA==',
    '-----END FAKE TEST KEY-----',
  ]

  afterEach(() => {
    vi.useRealTimers()
    localStorage.clear()
    sessionStorage.clear()
  })

  async function ask(client: FakeClient = setup()) {
    const card = await client.secret.raise()
    renderWith(<LiveCard id={card.id} />, client)
    return client
  }
  const field = () => screen.getByTestId('secret-field') as HTMLInputElement | HTMLTextAreaElement
  const save = () => screen.getByTestId('secret-save') as HTMLButtonElement
  const paste = (text: string) =>
    fireEvent.paste(field(), {
      clipboardData: { getData: (k: string) => (k === 'text' || k === 'text/plain' ? text : '') },
    })

  describe('a value of several lines', () => {
    it('goes to the Mac exactly as pasted: the line breaks inside stay, only the one final line end is dropped', async () => {
      const client = await ask()
      paste(`${BLOCK.join('\n')}\n`)
      expect(field().type).toBe('password') // still hidden
      expect(screen.getByTestId('secret-multi-note').textContent).toContain('4 lines pasted')
      fireEvent.click(armed(save()))
      await waitFor(() => expect(screen.getByTestId('secret-ended').textContent).toContain('Saved: Weather key'))
      expect(client.secret.opened()).toBe(BLOCK.join('\n'))
    })

    it('keeps carriage returns as pasted (a block with Windows line ends is not rewritten)', async () => {
      const client = await ask()
      paste(`${BLOCK.join('\r\n')}\r\n`)
      fireEvent.click(armed(save()))
      await waitFor(() => expect(screen.getByTestId('secret-ended').textContent).toContain('Saved'))
      expect(client.secret.opened()).toBe(BLOCK.join('\r\n'))
    })

    it('Show reads it back with its lines, Hide hides it, and Clear empties it so a short one can be typed', async () => {
      await ask()
      paste(BLOCK.join('\n'))
      await userEvent.click(screen.getByTestId('secret-show'))
      expect((field() as HTMLTextAreaElement).value).toBe(BLOCK.join('\n'))
      await userEvent.click(screen.getByTestId('secret-show'))
      expect(field().type).toBe('password')
      await userEvent.click(screen.getByTestId('secret-clear'))
      expect(field().value).toBe('')
      expect(screen.queryByTestId('secret-multi-note')).toBeNull()
      fireEvent.change(field(), { target: { value: 'fake-short-value' } })
      expect(field().value).toBe('fake-short-value')
    })

    it('a one-line paste is left to the field as before (no note, still typed text)', async () => {
      await ask()
      paste('fake-one-line-value\n')
      expect(screen.queryByTestId('secret-multi-note')).toBeNull()
    })
  })

  describe('while hidden, the value is not in the page text', () => {
    it('a typed value and a pasted block are in no attribute or text of the page (the DOM property holds the typed one)', async () => {
      await ask()
      fireEvent.change(field(), { target: { value: 'fake-typed-value-7d41' } })
      expect(field().value).toBe('fake-typed-value-7d41')
      expect(field().hasAttribute('value')).toBe(false)
      expect(document.body.innerHTML).not.toContain('fake-typed-value-7d41')
      fireEvent.change(field(), { target: { value: '' } })
      paste(`${BLOCK.join('\n')}\n`)
      expect(document.body.innerHTML).not.toContain('BEGIN FAKE TEST KEY')
      expect(document.body.innerHTML).not.toContain('ZmFrZS10ZXN0')
    })
  })

  describe('a value that is too long', () => {
    it('is refused in plain words and sent nowhere: nothing is cut to fit', async () => {
      const client = await ask()
      fireEvent.change(field(), { target: { value: 'k'.repeat(SECRET_VALUE_MAX_BYTES + 1) } })
      expect(field().value).toHaveLength(SECRET_VALUE_MAX_BYTES + 1) // not cut by the field
      fireEvent.click(armed(save()))
      expect((await screen.findByTestId('secret-error')).textContent).toMatch(/longer than 8 KB.*Nothing was saved/)
      expect(client.secret.calls.filter((c) => c.startsWith('give'))).toEqual([])
    })

    it('counts bytes, not letters: 4000 two-byte letters are too long, and a value of exactly the most still goes', async () => {
      const client = await ask()
      fireEvent.change(field(), { target: { value: 'é'.repeat(4097) } })
      fireEvent.click(armed(save()))
      expect((await screen.findByTestId('secret-error')).textContent).toContain('longer than 8 KB')
      fireEvent.change(field(), { target: { value: 'k'.repeat(SECRET_VALUE_MAX_BYTES) } })
      fireEvent.click(armed(save()))
      await waitFor(() => expect(screen.getByTestId('secret-ended').textContent).toContain('Saved'))
      expect(client.secret.opened()).toHaveLength(SECRET_VALUE_MAX_BYTES)
    })
  })
})

// States of the private card that the first round missed (#2464 review): a field emptied for privacy while the Mac was away, a No thanks
// while the Mac was away, a No thanks that is still "resolved", a value of exactly the most plus a line end, and Settings with an older Mac.
describe('secret states', () => {
  afterEach(() => cleanup())

  async function ask(client: FakeClient = setup()) {
    const card = await client.secret.raise()
    renderWith(<LiveCard id={card.id} />, client)
    return { client, card }
  }
  const field = () => screen.getByTestId('secret-field') as HTMLInputElement
  const save = () => screen.getByTestId('secret-save') as HTMLButtonElement

  describe('H2: the words follow what is true about the field', () => {
    it('after the Mac was away at Save and the field was then emptied for privacy, it does not say the entry is still here', async () => {
      const { client } = await ask()
      fireEvent.change(field(), { target: { value: 'fake-kept-value' } })
      act(() => client.setMacOnline(false))
      fireEvent.click(armed(save()))
      expect((await screen.findByTestId('secret-error')).textContent).toBe(SECRET_WORDING.offline)
      act(() => {
        window.dispatchEvent(new Event('pagehide')) // the phone is locked
      })
      await waitFor(() => expect(field().value).toBe(''))
      expect(screen.getByTestId('secret-error').textContent).toMatch(/emptied/i)
    })
  })

  describe('H3 and H4: No thanks', () => {
    it('while the Mac is away it shows Not given at once, and Save can no longer be sent', async () => {
      const { client } = await ask()
      act(() => client.setMacOnline(false))
      client.resolveCard = async () => {} // taken by the relay, the card itself has not changed yet
      await userEvent.click(screen.getByTestId('secret-second'))
      expect((await screen.findByTestId('secret-ended')).textContent).toContain('Not given')
      expect(screen.queryByTestId('secret-save')).toBeNull()
      expect(screen.queryByTestId('secret-field')).toBeNull()
      expect(client.secret.calls.filter((c) => c.startsWith('give'))).toEqual([])
    })

    it('a card that is resolved by a No thanks says Not given, not Saving…', async () => {
      const { client, card } = await ask()
      act(() =>
        client.store.setState((s) => ({
          cards: s.cards.map((x) =>
            x.id === card.id
              ? {
                  ...x,
                  state: 'resolved' as const,
                  resolution: {
                    action: 'kill' as const,
                    at: '2026-10-28T15:00:00.000Z',
                    edited: false,
                    payload_hash: x.payload_hash,
                  },
                }
              : x,
          ),
        })),
      )
      await waitFor(() => expect(document.body.textContent).toContain('Not given'))
      expect(document.body.textContent).not.toContain('Saving…')
    })
  })

  describe('H7: the bytes that are checked are the bytes that are sealed', () => {
    it('exactly the most plus a line end is refused in words, not reported as a lost connection', async () => {
      const { client } = await ask()
      const text = `a\n${'k'.repeat(SECRET_VALUE_MAX_BYTES - 2)}\n` // 2 + 8190 + 1 = 8193 bytes
      fireEvent.paste(field(), { clipboardData: { getData: () => text } })
      fireEvent.click(armed(save()))
      expect((await screen.findByTestId('secret-error')).textContent).toBe(SECRET_WORDING.tooLong)
      expect(client.secret.calls.filter((c) => c.startsWith('give'))).toEqual([])
    })
  })

  describe('H8: the words under the field match what is in it', () => {
    // the phone is locked or another app is opened: the page is hidden, not closed
    const hide = () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      act(() => void document.dispatchEvent(new Event('visibilitychange')))
      Reflect.deleteProperty(document, 'visibilityState')
    }
    const errText = () => screen.queryByTestId('secret-error')?.textContent ?? null
    const fail = async (client: FakeClient) => {
      act(() => client.setMacOnline(false))
      fireEvent.click(armed(save()))
      await screen.findByTestId('secret-error')
    }

    it('a Save on its way, the phone locked, the connection fails: the field is empty and the words say emptied, not still here', async () => {
      const client = setup()
      await ask(client)
      let reject: (e: Error) => void = () => {}
      client.secret.give = () =>
        new Promise((_, r) => {
          reject = r
        })
      fireEvent.change(field(), { target: { value: 'fake-in-flight' } })
      fireEvent.click(armed(save()))
      hide()
      await act(async () => reject(new Error('gone')))
      await waitFor(() => expect(errText()).toBe(SECRET_WORDING.emptied))
      expect(field().value).toBe('')
    })

    it('a failed Save, the phone locked, the value pasted again: the emptied words are gone beside the filled field', async () => {
      const client = setup()
      await ask(client)
      fireEvent.change(field(), { target: { value: 'fake-one' } })
      await fail(client)
      hide()
      await waitFor(() => expect(errText()).toBe(SECRET_WORDING.emptied))
      fireEvent.paste(field(), { clipboardData: { getData: () => 'fake-two' } })
      expect(errText()).toBeNull()
      fireEvent.change(field(), { target: { value: 'fake-three' } })
      expect(errText()).toBeNull()
    })

    it('a failed Save of several lines, then Clear: "still here" is gone', async () => {
      const client = setup()
      await ask(client)
      fireEvent.paste(field(), { clipboardData: { getData: () => 'a\nb\nc' } })
      await fail(client)
      expect(errText()).toBe(SECRET_WORDING.offline)
      fireEvent.click(screen.getByTestId('secret-clear'))
      expect(errText()).toBeNull()
    })

    it('a failed Save, then a No thanks that fails to send: "still here" is gone', async () => {
      const client = setup()
      await ask(client)
      fireEvent.change(field(), { target: { value: 'fake-x' } })
      await fail(client)
      client.resolveCard = async () => {
        throw new Error('That did not go through.')
      }
      fireEvent.click(screen.getByTestId('secret-second'))
      await waitFor(() => expect(document.body.textContent).not.toContain('Your entry is still here'))
    })

    it('a Save on an empty field, then the page hidden: no "Emptied", nothing was entered', async () => {
      await ask()
      fireEvent.click(armed(save()))
      await screen.findByTestId('secret-error')
      hide()
      expect(errText()).not.toBe(SECRET_WORDING.emptied)
    })

    it('a value typed and never saved, then the page hidden: the field empties and says so', async () => {
      await ask()
      fireEvent.change(field(), { target: { value: 'fake-typed' } })
      hide()
      await waitFor(() => expect(errText()).toBe(SECRET_WORDING.emptied))
      expect(field().value).toBe('')
    })

    it('after a successful Save no message stays', async () => {
      const client = setup()
      await ask(client)
      fireEvent.change(field(), { target: { value: 'fake-ok' } })
      await fail(client)
      act(() => client.setMacOnline(true))
      fireEvent.change(field(), { target: { value: 'fake-ok' } })
      fireEvent.click(armed(save()))
      await waitFor(() => expect(screen.queryByTestId('secret-field')).toBeNull())
      expect(screen.queryByTestId('secret-error')).toBeNull()
    })
  })
})
