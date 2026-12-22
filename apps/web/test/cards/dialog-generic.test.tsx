// The generic menu card (a numbered menu the Mac read off a pane): the screen's text as read, one button per row, and one signed answer with that
// row's index.

import {
  type CardT,
  cardNotice,
  composeDialogCard,
  DIALOG_WORDING,
  NATIVE_APPROVABLE_KINDS,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { pushApproveRefusal } from '../../src/features/cards/pushApprove.ts'
import { armed } from '../helpers/arm.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

const NOW = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const menu: WorkerDialogT = {
  id: 'Gm4Zq3LmWt5RcXvNa2KdBe',
  kind: 'generic_select',
  subject: 'Choose an output format ⏎ How should <b>it</b> be written? ‮ ⏎ 1. JSON: One object per row',
  options: ['JSON', 'CSV <img src=x>', 'Cancel'],
  cursor: null,
  seen_at: iso(NOW),
  expires_at: iso(NOW + 900_000),
}
const card = (over: Partial<CardT> = {}): CardT => ({
  ...(composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
    dialog: menu,
    thread_id: 'general',
    thread_name: 'General',
    now: NOW,
  }) as CardT),
  ...over,
})
const show = (c: CardT) => {
  const client = setup({ cards: [c] })
  renderWith(<LiveCard id={c.id} />, client)
  return client
}

describe('the generic menu card', () => {
  it('shows the screen text line by line as read, as plain text with hidden characters marked, and one button per row', () => {
    show(card())
    expect(screen.getByRole('heading', { name: "A menu in General's session" })).toBeTruthy()
    expect(screen.getByTestId('dialog-subject').textContent).toBe(
      'Choose an output format\nHow should <b>it</b> be written? ⟦U+202E⟧\n1. JSON: One object per row',
    )
    expect(screen.getByTestId('dialog-subject').querySelector('b')).toBeNull()
    expect(
      within(screen.getByTestId('dialog-buttons'))
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['JSON', 'CSV <img src=x>', 'Cancel'])
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('a high-risk menu shows its warning line, and a harmless one shows none', () => {
    show(card())
    expect(screen.getByTestId('dialog-warning').textContent).toContain(DIALOG_WORDING.menuWarning.unknown)
    cleanup()
    const plain = composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
      dialog: menu,
      thread_id: 'general',
      thread_name: 'General',
      now: NOW,
      menu: { menu: 'harmless', warning: null },
    }) as CardT
    show(plain)
    expect(screen.queryByTestId('dialog-warning')).toBeNull()
  })

  it('a notification tap never approves a dialog card, and its notice is not the whole card', () => {
    const high = card()
    expect(high.risk).toBe('high')
    // the page's own rule for a notification Approve that opened the app (pushApprove.ts)
    expect(pushApproveRefusal(high, { config: null, nowMs: NOW })).toBe('kind')
    expect(NATIVE_APPROVABLE_KINDS).not.toContain('dialog')
    expect(cardNotice(high).complete).toBe(false)
  })

  it('a tap sends one resolve with that row and no words', async () => {
    const client = show(card())
    const resolve = vi.spyOn(client, 'resolveCard')
    await act(async () => void fireEvent.click(armed(screen.getByRole('button', { name: 'Cancel' }))))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    const [id, input] = resolve.mock.calls[0] as [string, Record<string, unknown>]
    expect(id).toBe('c_01JBF3V7Q8K2M4N6P8R0S2T40A')
    expect(input).toMatchObject({ action: 'primary', choice: 2 })
    expect(input).not.toHaveProperty('text')
  })

  it('answered elsewhere, it says on which device and does not claim the agent is starting', () => {
    const at = iso(NOW)
    show(
      card({
        state: 'done',
        resolution: { action: 'primary', by: 'Spare phone', at } as never,
        result: { ok: true, text: 'CSV', at, ran: true },
      }),
    )
    expect(screen.getByTestId('dialog-meta').textContent).toContain('Answered on Spare phone')
    expect(screen.getByTestId('dialog-meta').textContent).not.toContain('agent is starting')
    expect(screen.queryByTestId('dialog-buttons')).toBeNull()
  })
})
