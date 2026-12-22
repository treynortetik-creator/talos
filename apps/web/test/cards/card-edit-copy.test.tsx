import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

let written: string[]
beforeEach(() => {
  written = []
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async (t: string) => void written.push(t)) },
  })
})
afterEach(() => Reflect.deleteProperty(navigator, 'clipboard'))

describe('CardView: Copy while editing', () => {
  it('copies the body currently visible in the editor, not the original', async () => {
    const card = makeCard()
    renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
    await userEvent.click(armed(screen.getByRole('button', { name: 'Edit' })))
    const changed = 'Updated release notes 🌙 שלום'
    const box = screen.getByRole('textbox', { name: 'Message body' })
    fireEvent.change(box, { target: { value: changed } })
    await userEvent.click(armed(screen.getByRole('button', { name: /^More actions for/ })))
    await userEvent.click(armed(screen.getByRole('menuitem', { name: 'Copy' })))
    await waitFor(() => expect(written.length).toBe(1))
    expect(written[0]).toContain(changed)
    expect(written[0]).not.toContain('thanks for holding the room')
  })
})

describe('CardView: oversized body edit', () => {
  it('says the 20,000-character limit instead of sending an over-long body', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    const spy = vi.spyOn(client, 'resolveCard')
    renderWith(<LiveCard id={card.id} />, client)
    await userEvent.click(armed(screen.getByRole('button', { name: 'Edit' })))
    fireEvent.change(screen.getByRole('textbox', { name: 'Message body' }), { target: { value: 'z'.repeat(20_001) } })
    await userEvent.click(armed(screen.getByRole('button', { name: /edited$/ })))
    expect((await screen.findByRole('alert')).textContent).toMatch(/20,000/)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('CardView: View details', () => {
  it('says so when the card has no payload, instead of showing null', async () => {
    const card = makeCard()
    expect(card.payload).toBeUndefined()
    renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
    await userEvent.click(armed(screen.getByRole('button', { name: /^More actions for/ })))
    await userEvent.click(armed(screen.getByRole('menuitem', { name: 'View details' })))
    expect(screen.getByTestId('card-details').textContent).not.toBe('null')
    expect(screen.getByTestId('card-details').textContent).toMatch(/no additional details/i)
  })
})
