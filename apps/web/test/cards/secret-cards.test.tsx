import { SECRET_FIELD_IDLE_MS, SECRET_VALUE_MAX_BYTES, SECRET_WORDING } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { armed } from '../helpers/arm.ts'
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

    it('offline: nothing is sent, the value stays in the field, and the card says so', async () => {
      const client = setup({ macOffline: true })
      await ask({}, client)
      typeAndSave()
      await waitFor(() => expect(screen.getByTestId('secret-error').textContent).toBe(SECRET_WORDING.offline))
      expect(field().value).toBe(VALUE)
      expect(client.secret.calls.filter((c) => c.startsWith('give'))).toEqual([])
      expect(client.sent.filter((f) => f.type === 'secret.give')).toEqual([])
    })
  })

  describe('not giving it', () => {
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
    it('keeps carriage returns as pasted (a block with Windows line ends is not rewritten)', async () => {
      const client = await ask()
      paste(`${BLOCK.join('\r\n')}\r\n`)
      fireEvent.click(armed(save()))
      await waitFor(() => expect(screen.getByTestId('secret-ended').textContent).toContain('Saved'))
      expect(client.secret.opened()).toBe(BLOCK.join('\r\n'))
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
    it('counts bytes, not letters: 4097 two-byte letters are too long, and a value of exactly the most still goes', async () => {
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

describe('secret states', () => {
  afterEach(() => cleanup())

  async function ask(client: FakeClient = setup()) {
    const card = await client.secret.raise()
    renderWith(<LiveCard id={card.id} />, client)
    return { client, card }
  }

  describe('No thanks', () => {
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
  })
})
