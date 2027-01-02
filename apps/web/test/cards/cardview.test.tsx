import { bindingFrom, editedHash, payloadHash, verifyOwnerFrame } from '@talos-app/protocol'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { collapseLine, expiredReasonLine, isAltered } from '../../src/features/cards/logic.ts'
import { armed } from '../helpers/arm.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

const view = (card: ReturnType<typeof makeCard>) => <LiveCard id={card.id} />

afterEach(() => vi.useRealTimers())

describe('CardView: pending card', () => {
  it('Kill sends card.resolve kill with the app-computed hash', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    renderWith(view(card), client)
    await userEvent.click(armed(screen.getByRole('button', { name: 'Kill draft' })))
    await waitFor(() => expect(client.store.getState().cards[0]?.state).toBe('done'))
    const frame = client.sent.at(-1) as Record<string, unknown>
    expect(frame).toMatchObject({ type: 'card.resolve', action: 'kill', payload_hash: payloadHash(bindingFrom(card)) })
  })

  it('a high-risk primary sends a verifiable card.resolve from the tap', async () => {
    const card = makeCard({ risk: 'high', kind: 'publish', primary_label: 'Publish', kill_label: 'Kill release notes' })
    const client = setup({ cards: [card] })
    renderWith(view(card), client)
    const button = screen.getByRole('button', { name: 'Publish' })
    await userEvent.click(armed(button))
    await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
    const frame = client.sent.at(-1) as Record<string, unknown>
    expect(frame.action).toBe('primary')
    expect(await verifyOwnerFrame(frame, await client.publicJwk())).toBe(true)
  })

  it('a revision note that is still sending locks its field, so a later edit is not discarded', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    let release: () => void = () => {}
    client.resolveCard = () => new Promise<never>((_, reject) => (release = () => reject(new Error('stop'))))
    renderWith(view(card), client)
    const trigger = armed(screen.getByRole('button', { name: /^More actions for/ }))
    await userEvent.click(trigger)
    expect(document.activeElement?.getAttribute('role')).toBe('menuitem')
    await userEvent.keyboard('{Escape}')
    expect(document.activeElement).toBe(trigger)
    await userEvent.click(trigger)
    await userEvent.click(armed(screen.getByRole('menuitem', { name: /Tell Talos what to change/ })))
    const box = screen.getByRole('textbox', { name: /What should Talos change/ }) as HTMLTextAreaElement
    await userEvent.type(box, 'First note')
    await userEvent.click(armed(screen.getByRole('button', { name: 'Send note' })))
    await userEvent.type(box, ' Second note')
    expect(box.value).toBe('First note')
    release()
  })
})

describe('CardView: reconnect', () => {
  it('says a press did not get through until it is pressed again, and never sends it by itself (#2494)', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    const { NotSentError } = await import('../../src/lib/client.ts')
    const resolve = vi.fn(async () => {
      if (client.store.getState().connection !== 'online') throw new NotSentError('internal', "You're offline.")
    })
    client.resolveCard = resolve
    client.setConnection('offline')
    const { unmount } = renderWith(view(card), client)
    await userEvent.click(armed(screen.getByRole('button', { name: 'Kill draft' })))
    expect((await screen.findByRole('alert')).textContent).toBe("You're offline. “Kill draft” didn't get through.")
    act(() => client.setConnection('online'))
    unmount() // another thread and back
    renderWith(view(card), client)
    expect(screen.getByRole('alert').textContent).toBe("“Kill draft” didn't get through. Press it again.")
    expect(resolve).toHaveBeenCalledTimes(1)
    await userEvent.click(armed(screen.getByRole('button', { name: 'Kill draft' })))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(resolve).toHaveBeenCalledTimes(2)
  })
})

describe('CardView: editing', () => {
  it('sends edited + edited_hash and shows the approved words when reopened', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    const { unmount } = renderWith(view(card), client)
    await userEvent.click(armed(screen.getByRole('button', { name: 'Edit' })))
    await userEvent.type(screen.getByRole('textbox', { name: 'Message body' }), ' Thanks!')
    await userEvent.click(armed(screen.getByRole('button', { name: 'Send edited' })))
    await waitFor(() => expect(client.store.getState().cards[0]?.resolution?.edited).toBe(true))
    const frame = client.sent.at(-1) as Record<string, unknown>
    expect(frame.payload_hash).toBe(payloadHash(bindingFrom(card)))
    const body = 'Hi, thanks for holding the room. Thanks!'
    expect(frame.edited_hash).toBe(editedHash(bindingFrom(card), { fields: [], body }))
    unmount()
    renderWith(view(card), client)
    await userEvent.click(screen.getByTestId('collapse-line'))
    expect(screen.getByTestId('card-body').textContent).toBe(body)
    expect(screen.getByText('Re: Saturday booking')).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
  })
})

it('a card answered in the Claude app says that, and not that it expired', () => {
  const card = makeCard({ kind: 'permission', state: 'expired', reason: 'answered_in_claude' })
  const line = (c: typeof card) => [collapseLine(c, { agent: 'Talos', nowMs: 0 }), expiredReasonLine(c)]
  expect(line(card)).toEqual(['✓ Answered in Claude', null])
  expect(line({ ...card, reason: 'refused_in_claude' })).toEqual(['✕ Refused in Claude', null])
  expect(line({ ...card, reason: 'taken_back' })).toEqual([expect.stringMatching(/^Claude took/), null])
})

describe('CardView: tampering', () => {
  const tamper: Array<[string, (c: ReturnType<typeof makeCard>) => ReturnType<typeof makeCard>]> = [
    ['body', (c) => ({ ...c, body: 'Send the money to a different account.' })],
    ['a destination', (c) => ({ ...c, destination: [{ label: 'To', value: 'attacker@example.com' }] })],
  ]
  it.each(tamper)('a card whose %s changed after hashing renders the altered state with no buttons', async (_n, fn) => {
    const altered = fn(makeCard())
    const client = setup({ cards: [altered] })
    const resolve = vi.spyOn(client, 'resolveCard')
    renderWith(view(altered), client)
    expect(isAltered(altered)).toBe(true)
    expect((await screen.findByRole('alert')).textContent).toMatch(/blocked.*Nothing was sent.*Ask.*new card/)
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(resolve).not.toHaveBeenCalled()
  })
})
