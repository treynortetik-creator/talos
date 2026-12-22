// An expired card says why (issue #1569): `card.update`'s reason is kept and drawn as one muted line.
import { type CardT, composeDialogCard, composeSignInCard, SIGNIN_CLOSED_TEXT } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { expiredDialogReasonLine, expiredReasonLine } from '../../src/features/cards/logic.ts'
import { onCardUpdate } from '../../src/lib/socket-frames-cards.ts'
import type { FrameContext } from '../../src/lib/socket-frames-context.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

function apply(card: ReturnType<typeof makeCard>, frame: Record<string, unknown>) {
  let cards = [card]
  const ctx = {
    set: (fn: (s: { cards: typeof cards }) => { cards?: typeof cards }) => {
      cards = fn({ cards }).cards ?? cards
    },
    bumpSeq: () => {},
  } as unknown as FrameContext
  onCardUpdate(ctx, { type: 'card.update', card_id: card.id, ...frame } as never)
  return cards[0]
}

const REPLACED = 'This app view was replaced; nothing ran.'

describe('expired card reason (#1569)', () => {
  it('keeps the reason on an expired card, and drops it when the card leaves expired', () => {
    const card = makeCard({ kind: 'config' })
    const expired = apply(card, { state: 'expired', reason: REPLACED })
    expect(expired?.reason).toBe(REPLACED)
    expect(apply(expired as never, { state: 'done' })?.reason).toBeUndefined()
    expect(apply(card, { state: 'expired' })?.reason).toBeUndefined()
  })

  it('keeps the real reason when a bare `expired` follows, as after a late tap', () => {
    const first = apply(makeCard({ kind: 'config' }), { state: 'expired', reason: REPLACED })
    expect(apply(first as never, { state: 'expired', reason: 'expired' })?.reason).toBe(REPLACED)
    expect(apply(first as never, { state: 'expired' })?.reason).toBe(REPLACED)
    expect(apply(first as never, { state: 'expired', reason: 'bridge_stopped' })?.reason).toBe('bridge_stopped')
  })

  it('does not keep the code that turns a card into superseded', () => {
    expect(apply(makeCard({ kind: 'config' }), { state: 'expired', reason: 'superseded' })?.reason).toBeUndefined()
  })

  const line = (reason: string | undefined, state = 'expired') => expiredReasonLine({ state, reason } as never)

  // Every machine code the bridge sends with `state: 'expired'` (card-expiry, action-rule-asks, permission/relay,
  // permission/question, browser/import-cards), word for word: each must stay true for what its sender means.
  // `superseded` is drawn as replaced instead; bare `expired` says nothing new.
  it.each([
    // the tap was late, not the Mac: it is sent with the Mac online throughout (cards-ledger.ts, the 10-minute rule)
    ['mac_offline_too_long', 'Your tap took too long to arrive, so nothing ran and this card was closed.'],
    ['bridge_restarted', 'Talos restarted on your Mac, so this card was closed.'],
    ['bridge_stopped', 'Talos stopped on your Mac, so this card was closed.'],
    ['session_ended', 'Talos restarted on your Mac, so this prompt can no longer be answered here.'],
    ['relay_off', 'Talos stopped relaying permission prompts, so this card was closed.'],
    ['permission_repeat', 'You cleared this card. Nothing was sent: the prompt is still open at your Mac.'],
    ['permission_closed', 'That prompt can no longer be answered from here, so this card was closed.'],
    ['hook_gone', 'Talos lost touch with the prompt, so this card was closed.'],
    ['replaced_by_hook', 'A newer card for the same request replaced this one.'],
    ['prompt_over', 'The prompt was already over, so this card was closed.'],
    ['timeout', 'Nobody answered in time, so this card was closed.'],
    ['send_failed', 'Talos could not finish sending this, so this card was closed.'],
    ['unblocked', 'Nobody answered in time, so your agent carried on without an answer.'],
  ])('says the true words for %s', (code, words) => {
    expect(line(code)).toBe(words)
  })

  it('names the computer the host has in our words, and leaves free text alone', () => {
    const on = (reason: string, host: 'mac' | null) => expiredReasonLine({ state: 'expired', reason } as never, host)
    expect(on('bridge_restarted', 'mac')).toBe('Talos restarted on your Mac, so this card was closed.')
    expect(on('bridge_restarted', null)).toBe('Talos restarted on your computer, so this card was closed.')
    expect(on('Your Mac said no.', null)).toBe('Your Mac said no.')
  })

  it('says where to answer a dialog whose prompt may still be open, and only then', () => {
    const dialog = (reason: string) => expiredDialogReasonLine({ state: 'expired', reason } as never, 'mac')
    const next = 'If your agent is still waiting, answer it at your Mac.'
    for (const code of ['mac_offline_too_long', 'bridge_stopped', 'send_failed', 'hook_gone'])
      expect(dialog(code)).toBe(`${line(code)} ${next}`)
    for (const code of ['unblocked', 'prompt_over', REPLACED]) expect(dialog(code)).toBe(line(code))
    expect(dialog('expired')).toBeNull()
  })

  it('shows free text as it is, and nothing for the rest', () => {
    expect(line(REPLACED)).toBe(REPLACED)
    // the card stays pending on a hash mismatch, so neither code ever ends a card
    expect(line('hash_mismatch')).toBeNull()
    expect(line('card_hash_mismatch')).toBeNull()
    for (const code of ['some_new_code', 'some-new-code', 'someNewCode', 'SOME_CODE', 'app.gone', 'e:42', 'gone'])
      expect(line(code)).toBeNull()
    expect(line('Replaced.')).toBe('Replaced.')
    expect(line('constructor')).toBeNull()
    expect(line('expired')).toBeNull()
    expect(line(undefined)).toBeNull()
    expect(line(REPLACED, 'done')).toBeNull()
  })

  function dialogCard(reason: string): CardT {
    const now = Date.now()
    const made = composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
      dialog: {
        id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB',
        kind: 'agent_question',
        subject: 'Which one?',
        options: ['A', 'B'],
        cursor: null,
        seen_at: new Date(now).toISOString(),
        expires_at: new Date(now + 600_000).toISOString(),
      },
      thread_id: 'general',
      thread_name: 'General',
      now,
    })
    return { ...made, state: 'expired', reason } as CardT
  }

  it('does not tell a dialog card with a reason that the agent is still waiting', () => {
    const card = dialogCard('unblocked')
    renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
    expect(screen.getByTestId('expired-reason').textContent).toContain('carried on')
    expect(document.body.textContent).not.toContain('still waiting')
  })

  it('keeps the next step on a dialog card that ended because Talos stopped', () => {
    const card = dialogCard('bridge_stopped')
    renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
    expect(screen.getByTestId('dialog-result').textContent).toBe('Expired.')
    expect(screen.getByTestId('expired-reason').textContent).toMatch(/^Talos stopped on .*answer it at your /)
  })

  it('keeps a sign-in card’s own words beside the reason, and sends nobody to the Mac for it', () => {
    const now = Date.now()
    const made = composeSignInCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40B',
      prompt: {
        id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB',
        url: 'https://claude.ai/oauth/authorize?code=true&state=abc123',
        thread: 'general',
        retry: false,
        expires_at: new Date(now + 900_000).toISOString(),
      },
      thread_id: 'general',
      thread_name: 'General',
      now,
    })
    const card = { ...made, state: 'expired', reason: 'mac_offline_too_long' } as CardT
    renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
    expect(screen.getByTestId('dialog-result').textContent).toBe(SIGNIN_CLOSED_TEXT)
    expect(screen.getByTestId('expired-reason').textContent).toBe(line('mac_offline_too_long'))
  })

  it('draws the reason on the expired card, with hidden characters shown, and no line without one', () => {
    const card = makeCard({ kind: 'config', state: 'expired', reason: `${REPLACED}\u202e` })
    renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
    const t = screen.getByTestId('expired-reason').textContent ?? ''
    expect(t).toContain(REPLACED)
    expect(t).not.toContain('\u202e')
  })

  it('draws nothing extra for an expired card with no reason', () => {
    const card = makeCard({ kind: 'config', state: 'expired' })
    renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
    expect(screen.queryByTestId('expired-reason')).toBeNull()
  })
})
