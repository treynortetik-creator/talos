import { expect, mock, test } from 'bun:test'
import { SCHEDULE_CARD_SCHEMA } from '@talos-app/protocol'
import { onceMoved, resolveWhen } from '../../src/schedules/once-when.ts'
import { applyCardInner } from '../../src/schedules/service-cards.ts'
import { draft } from './chronos-box.ts'

test('after travel, an explicit offset preserves the instant and an ambiguous local time is refused', () => {
  const clocks = { now: Date.parse('2026-10-05T18:00Z'), zone: 'Pacific/Honolulu', settingsZone: 'America/New_York' }
  const resolve = (at: string) => resolveWhen({ type: 'once', at }, clocks)
  expect(resolve('2026-10-05T15:00').ok).toBe(false)
  expect(resolve('2026-10-05T15:00-04:00')).toEqual({ ok: true, when: { type: 'once', at: '2026-10-05T09:00' } })
})

test('an approval is stale only when the new zone would shift the run', () => {
  const run = { at: '2027-01-05T15:00', on: true, reused: false, catchupMin: 60 }
  expect(onceMoved(run, 'America/New_York', 'Europe/Berlin')).toBe(true)
  expect(onceMoved(run, 'America/New_York', 'Etc/GMT+5')).toBe(false)
})

test('the Mac moves while the card waits: approving it saves nothing and says why', async () => {
  const payload = {
    schema: SCHEDULE_CARD_SCHEMA,
    proposed_by: 'agent',
    client_ref: null,
    expected_etag: null,
    change: {
      op: 'create',
      draft: { ...draft({ when: { type: 'once', at: '2026-10-05T15:00' } }), thread_id: 'inbox' },
    },
    preview: { tz: 'America/New_York', when_text: '15:00', next_runs: ['2026-10-05T19:00:00Z'] },
  }
  const apply = mock()
  const service = {
    ctx: { store: { kvGet: () => null } },
    cardProposer: () => null,
    chronos: () => null,
    managed: () => true,
    safeSnapshot: async () => ({ health: { tz: 'Europe/Berlin' } }),
    ensure: async () => ({ state: 'ready', adapter: { apply } }),
  }
  const finish = mock(async () => {})
  await applyCardInner.call(service as never, { id: 'hotel', payload } as never, finish)
  expect(finish).toHaveBeenCalledWith(
    false,
    expect.stringContaining('time zone changed from America/New_York to Europe/Berlin'),
  )
  expect(apply).not.toHaveBeenCalled()
})
