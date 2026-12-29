import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ItemSheet } from '../../src/features/threads/ItemSheet.tsx'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => vi.useRealTimers())

describe('snooze', () => {
  it("the item sheet's times are in the agent timezone, not the phone clock's", async () => {
    const item = makeItem()
    const client = setup({ inbox: [item] })
    client.store.setState((s) =>
      s.config ? { config: { ...s.config, timezone: 'Pacific/Auckland', quiet_window: null } } : {},
    )
    const spy = vi.spyOn(client, 'updateInbox')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-06-01T15:00:00Z')) // Tuesday morning in Auckland
    renderWith(<ItemSheet item={item} onClose={() => {}} />, client)
    await userEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    await userEvent.click(screen.getByRole('button', { name: /^Tomorrow morning/ }))
    const patch = spy.mock.calls[0]?.[1]
    expect(patch?.snoozeUntil).toBe('2026-06-02T21:00:00.000Z') // Wednesday, 9 am NZST
  })
})
