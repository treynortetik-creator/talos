// The company spend meter's words (features/session/spend.ts) and where they show: the header chip, the Session panel and the
// spoken label. With a spend_limit reading it replaces the weekly figure; without one every look is exactly what it was.

import type { SessionStateT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { chipParts, usageLabel } from '../../src/features/session/logic.ts'
import { SessionPanel } from '../../src/features/session/SessionPanel.tsx'
import { SessionChip } from '../../src/features/session/SessionTrigger.tsx'
import { spendAsOf, spendChip, spendOf, spendWords } from '../../src/features/session/spend.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const NOW = Date.parse('2026-12-01T12:00:00.000Z')
const row = (r: Record<string, unknown>) =>
  ({ rate_limits: [{ kind: 'spend_limit', ...r }] }) as unknown as SessionStateT
const of = (r: Record<string, unknown>) => spendOf(row(r))

describe('spendOf and the words', () => {
  it('dollars known: whole dollars, the period word, the ring is used over limit', () => {
    const s = of({ percent: 41, used_usd: 412.4, limit_usd: 1000, period: 'monthly' })
    expect(s && spendWords(s)).toBe('$412 of $1,000 this month')
    expect(s?.pct).toBe(41)
    expect(s && spendChip(s)).toEqual({ text: '$412 of $1,000', more: ' this month' })
  })
  it('the period word: this month, this week, today, and none when the period is unknown', () => {
    const w = (period?: string) => {
      const s = of({ used_usd: 5, limit_usd: 10, ...(period ? { period } : {}) })
      return s && spendWords(s)
    }
    expect(w('monthly')).toBe('$5 of $10 this month')
    expect(w('weekly')).toBe('$5 of $10 this week')
    expect(w('daily')).toBe('$5 of $10 today')
    expect(w()).toBe('$5 of $10')
    expect(w()).not.toMatch(/monthly|month/)
  })
  it('the ring comes from the dollars, not from a percent that may lag them', () => {
    expect(of({ percent: 10, used_usd: 250, limit_usd: 500 })?.pct).toBe(50)
  })
  it('only a percent: "Company limit: 41% used", never a dollar figure', () => {
    const s = of({ percent: 41 })
    expect(s && spendWords(s)).toBe('Company limit: 41% used')
    expect(s && spendChip(s)).toEqual({ text: 'limit 41%', more: ' used' })
    expect(s && spendWords(s)).not.toContain('$')
  })
  it('one dollar figure without the other is a percent-only reading, not a half-made sentence', () => {
    expect(spendWords(of({ percent: 30, used_usd: 12 }) as never)).toBe('Company limit: 30% used')
    expect(spendWords(of({ percent: 30, limit_usd: 100 }) as never)).toBe('Company limit: 30% used')
    expect(of({ used_usd: 12 })).toBeUndefined() // no percent and no pair: nothing to show
  })
  it('over the limit: a full ring, the warning, and "over by $12"', () => {
    const s = of({ percent: 100, used_usd: 512.2, limit_usd: 500, period: 'monthly' })
    expect(s?.over).toBe(true)
    expect(s?.pct).toBe(100)
    expect(s && spendWords(s)).toBe('$512 of $500 this month, over by $12')
    expect(s && spendChip(s)).toEqual({ text: 'over by $12', more: '' })
  })
  it('over by less than a dollar says "at the limit" in whole dollars, not "over by $0"', () => {
    const s = of({ percent: 100, used_usd: 500.3, limit_usd: 500, period: 'monthly' })
    expect(s && spendWords(s)).toBe('$500 of $500 this month')
    expect(s?.over).toBe(true)
  })
  it('a percent at 100 with no dollars is full and warned, with no invented amount', () => {
    const s = of({ percent: 100 })
    expect(s && spendWords(s)).toBe('Company limit: 100% used')
    expect(s?.over).toBe(true)
  })
  it('no spend_limit row, or a row with nothing in it: undefined (today’s look)', () => {
    expect(spendOf(undefined)).toBeUndefined()
    expect(spendOf({ rate_limits: [{ kind: 'seven_day', percent: 40 }] } as SessionStateT)).toBeUndefined()
    expect(of({})).toBeUndefined()
  })
  it('as of: always said, "just now" under two minutes, then minutes, hours, days; nothing when the Mac sent no time', () => {
    const at = (min: number | undefined) =>
      spendAsOf(
        row({ percent: 5, ...(min === undefined ? {} : { as_of: new Date(NOW - min * 60_000).toISOString() }) }),
        NOW,
      )
    expect(at(0)).toBe('as of just now')
    expect(at(2)).toBe('as of just now')
    expect(at(3)).toBe('as of 3 min ago')
    expect(at(185)).toBe('as of 3 h ago')
    expect(at(3 * 1440)).toBe('as of 3 d ago')
    expect(at(-5)).toBe('as of just now') // a time a little ahead of this clock is fresh
    expect(at(undefined)).toBeUndefined()
  })
})

describe('the chip parts and the spoken label', () => {
  it('a spend reading replaces the weekly figure in the parts and the label; context stays', () => {
    const st = {
      rate_limits: [
        { kind: 'seven_day', percent: 60 },
        { kind: 'spend_limit', percent: 41, used_usd: 412, limit_usd: 1000, period: 'monthly' },
      ],
      context: { percent: 31 },
    } as unknown as SessionStateT
    const parts = chipParts(st)
    expect(parts?.week).toBeUndefined()
    expect(parts?.spend?.pct).toBe(41)
    expect(parts?.ctx).toBe(31)
    expect(usageLabel(parts, 'live')).toBe('company limit $412 of $1,000 this month, context 31% used')
  })
  it('percent only, and over', () => {
    expect(usageLabel(chipParts(row({ percent: 41 })), 'live')).toBe('company limit 41% used')
    expect(usageLabel(chipParts(row({ percent: 100, used_usd: 512, limit_usd: 500, period: 'weekly' })), 'live')).toBe(
      'company limit $512 of $500 this week, over by $12',
    )
  })
  it('without a spend reading the parts and the label are exactly what they were', () => {
    const st = {
      rate_limits: [{ kind: 'seven_day', percent: 60 }],
      context: { percent: 31 },
    } as unknown as SessionStateT
    expect(chipParts(st)).toEqual({ week: 60, ctx: 31 })
    expect(usageLabel(chipParts(st), 'live')).toBe('weekly usage 60% used, context 31% used')
    expect(chipParts({ rate_limits: [{ kind: 'five_hour', percent: 9 }] } as SessionStateT)).toBeUndefined()
  })
})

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
    expect(usage.textContent).not.toMatch(/Weekly usage/)
    expect(within(usage).getByText('Company limit')).toBeTruthy()
    const bar = within(screen.getByTestId('meter-spend')).getByRole('progressbar')
    expect(bar.getAttribute('aria-valuenow')).toBe('41')
    expect(bar.getAttribute('aria-valuetext')).toBe('$412 of $1,000 this month, as of 3 min ago')
  })
  it('percent only, and the reset when the gateway sent one', async () => {
    const client = mount(<SessionPanel threadId="general" />)
    await screen.findByTestId('meter-week')
    client.session.patch({
      rate_limits: [{ kind: 'spend_limit', percent: 41, resets_at: iso(3 * 86_400_000), as_of: iso(0) }],
    })
    await waitFor(() =>
      expect(screen.getByTestId('meter-spend').textContent).toContain('Company limit: 41% used, as of just now'),
    )
    expect(screen.getByTestId('meter-spend').textContent).toMatch(/resets/)
    expect(screen.getByTestId('meter-spend').textContent).not.toContain('$')
  })
  it('no reset date is invented for a reading that has none', async () => {
    const client = mount(<SessionPanel threadId="general" />)
    await screen.findByTestId('meter-week')
    client.session.patch({
      rate_limits: [
        { kind: 'spend_limit', percent: 41, used_usd: 41, limit_usd: 100, period: 'monthly', as_of: iso(0) },
      ],
    })
    await waitFor(() => screen.getByTestId('meter-spend'))
    expect(screen.getByTestId('meter-spend').textContent).not.toMatch(/resets/)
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
  it('a calm reading is in the accent colour', async () => {
    const client = mount(<SessionPanel threadId="general" />)
    await screen.findByTestId('meter-week')
    client.session.patch({
      rate_limits: [{ kind: 'spend_limit', percent: 41, used_usd: 41, limit_usd: 100, as_of: iso(0) }],
    })
    await waitFor(() => screen.getByTestId('meter-spend'))
    const fill = within(screen.getByTestId('meter-spend')).getByRole('progressbar').firstElementChild as HTMLElement
    expect(fill.className).toContain('bg-accent')
    expect(fill.className).not.toContain('bg-warn')
  })
  it('the chip says it too, and the weekly "wk" is gone while it shows', async () => {
    const client = mount(<SessionChip />)
    await screen.findByTestId('session-chip')
    expect(screen.getByTestId('session-chip').textContent).toContain('wk 60%')
    client.session.patch({
      rate_limits: [
        { kind: 'spend_limit', percent: 41, used_usd: 412, limit_usd: 1000, period: 'monthly', as_of: iso(0) },
      ],
    })
    await waitFor(() => expect(screen.getByTestId('session-chip').textContent).toContain('$412 of $1,000 this month'))
    expect(screen.getByTestId('session-chip').textContent).not.toContain('wk')
  })
  it('with no spend reading the panel and chip are as before', async () => {
    mount(<SessionPanel threadId="general" />)
    const week = await screen.findByTestId('meter-week')
    expect(week.textContent).toContain('60% used')
    expect(screen.queryByTestId('meter-spend')).toBeNull()
  })
})
