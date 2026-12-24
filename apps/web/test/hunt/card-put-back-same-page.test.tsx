// @vitest-environment jsdom
// #2232: the page that sent a decision hides the card's buttons ("Sending…") until the card leaves `pending`. The relay sends no
// update when it takes the tap, so when it later puts the card back (the Mac never took the decision, or refused it) this page
// sees pending to pending: it kept "Sending…" for good and the card could not be decided again here.
import type { CardT } from '@talos-app/protocol'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LiveCard, makeCard, renderWith, setup } from '../cards/helpers.tsx'
import { armed } from '../helpers/arm.ts'

/** A card on screen whose tap the relay took and the Mac has not answered. */
async function tapped(button: RegExp) {
  const card = makeCard()
  const client = setup({ cards: [card] })
  const resolve = vi.spyOn(client, 'resolveCard').mockResolvedValue()
  renderWith(<LiveCard id={card.id} />, client)
  fireEvent.click(armed(await screen.findByRole('button', { name: button })))
  await waitFor(() => expect(screen.getByTestId('collapse-line').textContent).toMatch(/(Sending|Stopping)…/))
  expect(resolve).toHaveBeenCalledTimes(1)
  return { card, client, resolve }
}

describe('a card put back to pending on the page that decided it', () => {
  it.each([/^Send/, /Kill draft/])('offers its buttons again after %s, and a new tap is sent', async (button) => {
    const { card, client, resolve } = await tapped(button)
    act(() => client.emit('card.update', { card_id: card.id, state: 'pending', reason: 'resolve_rejected' }))
    expect(screen.queryByTestId('collapse-line')).toBeNull()
    fireEvent.click(armed(await screen.findByRole('button', { name: /^Send/ })))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
  })

  it('comes back with the edit, so the next tap does not send the unedited text', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    const resolve = vi.spyOn(client, 'resolveCard').mockResolvedValue()
    renderWith(<LiveCard id={card.id} />, client)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Message body' }), { target: { value: 'My own words' } })
    fireEvent.click(armed(screen.getByRole('button', { name: 'Send edited' })))
    await screen.findByTestId('collapse-line')
    act(() => client.emit('card.update', { card_id: card.id, state: 'pending', reason: 'resolve_rejected' }))
    fireEvent.click(armed(await screen.findByRole('button', { name: 'Send edited' })))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    expect(resolve.mock.calls[1]?.[1].edited).toMatchObject({ body: 'My own words' })
  })

  it('stays "Sending…" for another card put back, and for an update that only repeats the state', async () => {
    const { card, client } = await tapped(/^Send/)
    act(() => client.emit('card.update', { card_id: makeCard().id, state: 'pending', reason: 'resolve_rejected' }))
    act(() => client.emit('card.update', { card_id: card.id, state: 'pending' }))
    expect(screen.getByTestId('collapse-line').textContent).toContain('Sending…')
  })

  // The page was offline (a laptop asleep) for longer than the relay keeps frames: the update is gone, only `ready` tells.
  const ready = (client: Awaited<ReturnType<typeof tapped>>['client'], open_cards: CardT[]) =>
    act(() =>
      client.emit('ready', {
        session_id: 'sess_1',
        policy: { max_frame_bytes: 1, ping_ms: 1 },
        server_seq: 1,
        presence: client.store.getState().presence,
        open_cards,
      }),
    )

  it.each([/^Send/, /Kill draft/])(
    'offers its buttons again after %s when a new `ready` lists it as open',
    async (button) => {
      const { card, client, resolve } = await tapped(button)
      ready(client, [makeCard(), card])
      expect(screen.queryByTestId('collapse-line')).toBeNull()
      fireEvent.click(armed(await screen.findByRole('button', { name: /^Send/ })))
      await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    },
  )

  it('stays "Sending…" when a new `ready` does not list it: the decision is still on its way', async () => {
    const { client } = await tapped(/^Send/)
    ready(client, [makeCard()])
    ready(client, [])
    expect(screen.getByTestId('collapse-line').textContent).toContain('Sending…')
  })
})
