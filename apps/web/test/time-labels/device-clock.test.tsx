// The zone set in Talos (Settings, Timezone) can differ from the zone of the Mac the window is on. Cards, Needs you and message
import { screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'
import { restoreDeviceZone, setDeviceZone } from '../helpers/device-zone.ts'

const MAC_ZONE = 'Asia/Tokyo' // UTC+9 all year
const NOW = Date.parse('2026-12-16T15:01:00.000Z') // Thursday 12:01 AM on the Mac, Wednesday 3:01 PM in the Talos zone
const BEFORE_MIDNIGHT = '2026-12-16T14:53:00.000Z' // 11:53 PM on the Mac

restoreDeviceZone()
beforeEach(() => {
  setDeviceZone(MAC_ZONE)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** A client whose Talos zone is UTC. */
function utcClient(opts: Parameters<typeof setup>[0] = {}) {
  const client = setup(opts)
  client.store.setState((s) =>
    s.config ? { config: { ...s.config, timezone: 'UTC', quiet_window: { start: '22:00', end: '07:00' } } } : {},
  )
  return client
}
const done = (title: string, at: string, over: Record<string, unknown> = {}) =>
  makeCard({
    title,
    state: 'done',
    resolution: { action: 'primary', at, edited: false, payload_hash: 'sha256:x' },
    result: { ok: true, text: 'Sent', at },
    ...over,
  })

describe('cards when the Talos zone is not the zone of the Mac', () => {
  it('a card stamp reads exactly as the message bubble of the same minute beside it', async () => {
    const card = done('Reply', BEFORE_MIDNIGHT)
    const client = utcClient({ cards: [card] })
    const msg = {
      id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4M1',
      thread_id: 'general',
      author: 'agent' as const,
      kind: 'text' as const,
      format: 'plain' as const,
      text: 'bubble of the same minute',
      attachments: [],
      status: 'delivered' as const,
      via: 'app' as const,
      seq: 10,
      created_at: BEFORE_MIDNIGHT,
    }
    client.store.setState((s) => ({
      ...s,
      messages: {
        ...s.messages,
        general: [
          msg,
          { ...msg, id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4M2', seq: 11, text: '', kind: 'card' as const, card_id: card.id },
        ],
      },
    }))
    renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
    await screen.findByText('bubble of the same minute')
    const bubble = document.querySelector(`time[datetime="${BEFORE_MIDNIGHT}"]`)?.textContent
    expect(bubble).toBe('11:53 PM')
    expect((await screen.findByTestId('collapse-line')).textContent).toBe(`✓ Sent ${bubble}`)
  })
})
