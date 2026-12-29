import { type CardT, composeDialogCard, dialogAnswerText, type WorkerDialogT } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { LiveCard, renderWith, setup } from './helpers.tsx'

const NOW = Date.parse('2026-12-21T18:55:00.000Z') // a Monday
const at = new Date(NOW).toISOString()

const dialog = (over: Partial<CardT> = {}, d: Partial<WorkerDialogT> = {}): CardT => ({
  ...(composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4H0',
    dialog: {
      id: 'k3Xv9QpT2mLw8ZrNa5HdBe',
      kind: 'trust',
      subject: '~/Documents/x',
      options: ['No, exit', 'Yes, I trust this folder'],
      cursor: 1,
      seen_at: at,
      expires_at: new Date(NOW + 900_000).toISOString(),
      ...d,
    },
    thread_id: 'general',
    thread_name: 'General',
    now: NOW,
  }) as CardT),
  ...over,
})
const answered = (text: string): Partial<CardT> => ({
  state: 'done',
  resolution: { action: 'primary', at, edited: false, payload_hash: 'sha256:x', by: 'Test phone' },
  result: { ok: true, text, at, ran: true },
})
const show = (card: CardT) => {
  const client = setup({ cards: [card] })
  renderWith(<LiveCard id={card.id} />, client)
  return client
}
const line = () => screen.getByTestId('collapse-line').textContent

describe('CD27: a question card', () => {
  it('a hidden character shows as a token, whether the bridge marked it or not', () => {
    const { unmount } = renderWith(
      <LiveCard id="c_01JBF3V7Q8K2M4N6P8R0S2T4H0" />,
      setup({
        cards: [dialog(answered(dialogAnswerText('trust', '~/a\u202eb', 'Yes')), { subject: '~/a\u202eb' })],
      }),
    )
    expect(line()).toContain('~/a\u27e6U+202E\u27e7b')
    unmount()
    show(dialog(answered('Went to ~/a\u202eb')))
    expect(line()).toContain('~/a\u27e6U+202E\u27e7b')
  })
})
