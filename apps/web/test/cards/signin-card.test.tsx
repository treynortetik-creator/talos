// The sign-in card: Claude's link, a box for the code and Send. The code goes in the card's signed edit and nowhere else.

import { bindingFrom, type CardT, composeSignInCard, editedHash, SIGNIN_CODE_FIELD } from '@talos-app/protocol'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

const NOW = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const URL_OK = 'https://claude.ai/oauth/authorize?code=true&state=abc123'
const CODE = `abcDEF123_-#${'x'.repeat(150)}`

function signInCard(over: Partial<CardT> = {}, retry = false): CardT {
  const card = composeSignInCard({
    card_id: `c_01JBF3V7Q8K2M4N6P8R0S${String(Math.floor(Math.random() * 99999)).padStart(5, '0')}`,
    prompt: { id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB', url: URL_OK, thread: 'general', retry, expires_at: iso(NOW + 900_000) },
    thread_id: 'general',
    thread_name: 'General',
    now: NOW,
  }) as CardT
  return { ...card, ...over }
}
const show = (card: CardT) => {
  const client = setup({ cards: [card] })
  renderWith(<LiveCard id={card.id} />, client)
  return client
}
const box = () => screen.getByRole('textbox', { name: 'Sign-in code' }) as HTMLInputElement
const send = () => screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement

describe('the sign-in card', () => {
  it('says who needs signing in, links to the sign-in page, and has a code box and Send', () => {
    show(signInCard())
    expect(screen.getByRole('heading', { name: 'Claude needs you to sign in on General' })).toBeTruthy()
    const link = screen.getByRole('link', { name: 'Open the sign-in page' }) as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe(URL_OK)
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
    expect(link.className).toContain('min-h-11')
    expect(screen.getByText('claude.ai')).toBeTruthy()
    expect(box().getAttribute('autocapitalize')).toBe('none')
    expect(box().getAttribute('autocorrect')).toBe('off')
    expect(box().getAttribute('spellcheck')).toBe('false')
    expect(send().disabled).toBe(true)
    expect(screen.getByTestId('dialog-footnote').textContent).toBe('The code goes only to Claude on your computer.')
    expect(screen.queryByRole('button', { name: 'Open on the Mac' })).toBeNull()
  })

  it('Send signs the code as the card’s edit, trimmed, with the edited hash', async () => {
    const card = signInCard()
    const client = show(card)
    const resolve = vi.spyOn(client, 'resolveCard')
    fireEvent.change(box(), { target: { value: `  ${CODE}\n` } })
    expect(send().disabled).toBe(false)
    fireEvent.click(armed(send()))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    const edited = { fields: [{ key: SIGNIN_CODE_FIELD, value: CODE }] }
    expect(resolve).toHaveBeenCalledWith(card.id, {
      action: 'primary',
      payloadHash: card.payload_hash,
      edited,
      editedHash: editedHash(bindingFrom(card), edited),
    })
    // the fake client checks the edit as the real ledger does, so a card that refused it would stay pending
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
  })

  it('text that is not a code says so and cannot be sent, by the button or by Enter', () => {
    const client = show(signInCard())
    const resolve = vi.spyOn(client, 'resolveCard')
    fireEvent.change(box(), { target: { value: 'two words' } })
    expect(send().disabled).toBe(true)
    expect(box().getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText('A code is one piece with no spaces. Copy it again.')).toBeTruthy()
    fireEvent.submit(screen.getByTestId('signin-form'))
    expect(resolve).not.toHaveBeenCalled()
  })

  it('a retry says the last code did not work', () => {
    show(signInCard({}, true))
    expect(screen.getByTestId('dialog-body').textContent).toContain("That code didn't work")
  })

  it('a finished card keeps its title, says what came of it, and has no box or link', () => {
    const at = iso(NOW)
    show(
      signInCard({
        state: 'failed',
        resolution: { action: 'primary', at, edited: true, payload_hash: 'sha256:x' },
        result: { ok: false, text: "Claude didn't take that code.", at, ran: false },
      }),
    )
    expect(screen.getByRole('heading', { name: 'Claude needs you to sign in on General' })).toBeTruthy()
    expect(screen.getByTestId('dialog-result').textContent).toBe("Claude didn't take that code.")
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('an expired card says nothing is waiting for a code', () => {
    show(signInCard({ state: 'expired' }))
    expect(screen.getByTestId('dialog-result').textContent).toBe(
      'This sign-in is over. Nothing is waiting for a code on this card.',
    )
    expect(screen.queryByRole('textbox')).toBeNull()
  })
})
