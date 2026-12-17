import { fireEvent, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

describe('CardView: unsent edit across navigation', () => {
  it('restores the typed body after the card unmounts and mounts again', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    const first = renderWith(<LiveCard id={card.id} />, client)
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const draft = 'Updated release notes 🌙 שלום'
    fireEvent.change(screen.getByRole('textbox', { name: 'Message body' }), { target: { value: draft } })
    first.unmount()
    renderWith(<LiveCard id={card.id} />, client)
    expect((screen.getByRole('textbox', { name: 'Message body' }) as HTMLTextAreaElement).value).toBe(draft)
  })

  it('forgets the draft after Cancel edit', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    const first = renderWith(<LiveCard id={card.id} />, client)
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Message body' }), { target: { value: 'gone' } })
    await userEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    first.unmount()
    renderWith(<LiveCard id={card.id} />, client)
    expect(screen.queryByRole('textbox', { name: 'Message body' })).toBeNull()
  })
})
