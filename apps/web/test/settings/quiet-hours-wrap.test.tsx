// At the Largest text size the two Quiet hours time controls wrap or shrink inside the screen, never past its edge (#938).
import { screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { NotificationsSection } from '../../src/features/settings/sections.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('lets the time row wrap and each time control shrink', () => {
  const client = setup()
  client.store.setState((s) => ({
    config: s.config && { ...s.config, quiet_window: { start: '22:00', end: '07:00' } },
  }))
  renderWith(<NotificationsSection readOnly={false} />, client)
  expect(screen.getByLabelText('Quiet hours start').parentElement?.className).toContain('flex-wrap')
  for (const which of ['start', 'end']) {
    expect(screen.getByLabelText(`Quiet hours ${which}`).className).toContain('min-w-0')
  }
})
