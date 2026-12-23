// The company spend meter's words (features/session/spend.ts) and where they show: the header chip, the Session panel and the
// spoken label. With a spend_limit reading it replaces the weekly figure; without one every look is exactly what it was.

import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionPanel } from '../../src/features/session/SessionPanel.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

function mount(ui: React.ReactElement) {
  const client = setup({})
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>{ui}</MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return client
}
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString()

describe('the panel and the chip', () => {
  it('the panel shows the company limit instead of the weekly meter, with "as of"', async () => {
    const client = mount(<SessionPanel threadId="general" />)
    await screen.findByTestId('meter-week')
    client.session.patch({
      rate_limits: [
        { kind: 'seven_day', percent: 60, resets_at: iso(86_400_000) },
        {
          kind: 'spend_limit',
          percent: 41,
          used_usd: 412,
          limit_usd: 1000,
          period: 'monthly',
          as_of: iso(-3 * 60_000),
        },
      ],
    })
    await waitFor(() =>
      expect(screen.getByTestId('meter-spend').textContent).toContain('$412 of $1,000 this month, as of 3 min ago'),
    )
    const usage = screen.getByTestId('session-usage')
    expect(within(usage).queryByTestId('meter-week')).toBeNull()
    expect(usage.textContent).not.toMatch(/This week/)
    expect(usage.textContent).toMatch(/^Company limit: \$412/)
    const bar = within(screen.getByTestId('meter-spend')).getByRole('progressbar')
    expect(bar.getAttribute('aria-valuenow')).toBe('41')
    expect(bar.getAttribute('aria-valuetext')).toBe('$412 of $1,000 this month, as of 3 min ago')
  })
  it('over the limit: the bar is full and in the warning colour, and the words say by how much', async () => {
    const client = mount(<SessionPanel threadId="general" />)
    await screen.findByTestId('meter-week')
    client.session.patch({
      rate_limits: [
        { kind: 'spend_limit', percent: 100, used_usd: 512, limit_usd: 500, period: 'monthly', as_of: iso(0) },
      ],
    })
    await waitFor(() => screen.getByTestId('meter-spend'))
    const m = screen.getByTestId('meter-spend')
    expect(m.textContent).toContain('$512 of $500 this month, over by $12')
    const fill = within(m).getByRole('progressbar').firstElementChild as HTMLElement
    expect(fill.style.width).toBe('100%')
    expect(fill.className).toContain('bg-warn')
  })
})
