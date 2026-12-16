// Issue #846: opening More on a second card dismisses the first card's open menu.
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { MenuItem, OverflowMenu } from '../../src/features/cards/CardOverflowMenu.tsx'

function Card({ title }: { title: string }) {
  const [open, setOpen] = useState(false)
  return (
    <section aria-label={title}>
      <OverflowMenu title={title} open={open} onToggle={() => setOpen((o) => !o)} onClose={() => setOpen(false)}>
        <MenuItem onClick={() => {}}>View details</MenuItem>
      </OverflowMenu>
    </section>
  )
}

describe('card More menus', () => {
  it('opening a second card menu closes the first', async () => {
    const user = userEvent.setup()
    render(
      <>
        <Card title="Monday" />
        <Card title="Tuesday" />
      </>,
    )
    const [first, second] = screen.getAllByRole('button', { name: /^More actions for/ })
    await user.click(first as HTMLElement)
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    await user.click(second as HTMLElement)
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    expect(first?.getAttribute('aria-expanded')).toBe('false')
    expect(second?.getAttribute('aria-expanded')).toBe('true')
  })
})
