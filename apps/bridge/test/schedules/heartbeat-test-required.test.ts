import { expect, test } from 'bun:test'
import type { ScheduleCardBase } from '@talos-app/protocol'
import { HEARTBEAT_META_KEY, HEARTBEAT_TEST_VALID_MS, heartbeatConfigHashOf, ScheduleChange } from '@talos-app/protocol'
import { recordPass, testGate } from '../../src/heartbeat/tested.ts'
import { heartbeatProblemOf } from '../../src/schedules/heartbeat-problem.ts'
import { prepareCard } from '../../src/schedules/service-cards.ts'
import { testTempDir } from '../temp-dirs.ts'
import { draft } from './chronos-box.ts'
import { fixture } from './replay-box.ts'

const config = {
  schema: 'talos.heartbeat/1',
  mode: 'shadow',
  sources: [{ id: 'gh-main', kind: 'github', enabled: true, args: { repos: ['acme/widgets'] }, timeout_s: 30 }],
  mutes: [],
  wake_cap_per_day: 3,
  run_timeout_s: 120,
}
const create = (runner = 'session') =>
  ScheduleChange.parse({
    op: 'create',
    draft: {
      ...draft(),
      runner,
      thread_id: 'inbox',
      when: { type: 'times', days: 'weekdays', times: ['09:45', '12:15'] },
      meta: { [HEARTBEAT_META_KEY]: config },
    },
  })

test('a heartbeat must stay in its live session', () => {
  expect(heartbeatProblemOf(create(), null, 'general')).toBeNull()
})

test('only a fresh pass for these settings clears the warning', () => {
  const home = testTempDir('heartbeat-')
  const now = Date.UTC(2026, 9, 5)
  recordPass(home, heartbeatConfigHashOf({ ...config, wake_cap_per_day: 2 }), now)
  expect(testGate(home, now, create(), null)).toHaveProperty('warn')
  recordPass(home, heartbeatConfigHashOf(config), now)
  expect(testGate(home, now + HEARTBEAT_TEST_VALID_MS, create(), null)).toBeNull()
  expect(testGate(home, now + HEARTBEAT_TEST_VALID_MS + 1, create(), null)).toHaveProperty('warn')
})

test('turning on an unreadable job is refused', () => {
  const change = ScheduleChange.parse({
    op: 'update',
    id: 'check-in',
    base_etag: `sha256:${'a'.repeat(64)}`,
    set: { enabled: true },
  })
  expect(testGate(testTempDir('heartbeat-'), 0, change, null)).toHaveProperty('refuse')
})

test('a headless heartbeat may be switched off but never created or adopted as runnable', async () => {
  const base = fixture<ScheduleCardBase>('chronos-0.4', 'detail-times-meta')
  Object.assign(base.schedule, {
    runner: 'headless',
    permissions: 'full',
    thread_id: 'inbox',
    meta: { [HEARTBEAT_META_KEY]: config },
  })
  const { id, content_hash, etag } = base.schedule
  expect(heartbeatProblemOf({ op: 'update', id, base_etag: etag, set: { enabled: false } }, base, 'general')).toBeNull()
  const service = {
    ctx: { config: { config: { default_thread: 'general' }, thread: (id: string) => ({ id }) } },
    tooOldFor: () => null,
    baseOf: async () => ({ base, detail: { next_runs: [] } }),
    adapter: { approved: async () => null },
  }
  for (const change of [create('headless'), { op: 'adopt', id, content_hash } as const]) {
    const result = await prepareCard.call(service as never, change, {
      proposedBy: 'owner_form',
      threadId: 'general',
      origin: 'chat',
      clientRef: null,
    })
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('has to run in the live session') })
  }
})
