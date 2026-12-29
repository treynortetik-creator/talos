// Snapshot variants for the Schedules specs. Every one is derived from the golden-derived `schedules.snapshot` fixture
// (which comes from real Chronos output), changing only the fields a state needs. Hashes are opaque, as in Chronos.
import {
  type HealthIssueT,
  HeartbeatConfig,
  type SchedulerHealthT,
  ScheduleSnapshot,
  type ScheduleSnapshotT,
  type ScheduleT,
} from '@talos-app/protocol'
import snapshotFixture from '@talos-app/protocol/fixtures/frames/schedules.snapshot.json'

import { NOW_ISO } from './clock.ts'

export { NOW_ISO, NOW_MS } from './clock.ts'

export const base: ScheduleSnapshotT = ScheduleSnapshot.parse((snapshotFixture as { snapshot: unknown }).snapshot)
export const baseJob: ScheduleT = base.schedules[0] as ScheduleT

let n = 0
const sha = () => `sha256:${(++n).toString(16).padStart(64, 'a')}`
export const job = (over: Partial<ScheduleT> & { id: string }): ScheduleT => ({
  ...baseJob,
  etag: sha(),
  state_rev: sha(),
  content_hash: sha(),
  ...over,
})
export const health = (over: Partial<SchedulerHealthT> = {}): SchedulerHealthT => ({
  ...base.health,
  state: 'ok',
  issues: [],
  ...over,
})
export const issue = (
  code: HealthIssueT['code'],
  text: string,
  fix: string | null = null,
  severity: HealthIssueT['severity'] = 'error',
  schedule_id: string | null = null,
): HealthIssueT => ({ code, severity, text, fix, schedule_id, since: NOW_ISO })
export const snap = (over: Partial<ScheduleSnapshotT> = {}): ScheduleSnapshotT => ({ ...base, unreadable: [], ...over })

export const hbConfig = (over: Record<string, unknown> = {}) =>
  HeartbeatConfig.parse({
    schema: 'talos.heartbeat/1',
    mode: 'shadow',
    sources: [
      {
        id: 'github',
        kind: 'github',
        enabled: true,
        class: 'own',
        args: { repos: ['example-org/example-repo'] },
        timeout_s: 30,
      },
      { id: 'inbox', kind: 'inbox', enabled: true, args: {}, timeout_s: 30 },
      {
        id: 'disk',
        kind: 'command',
        enabled: true,
        class: 'own',
        args: { argv: ['/home/alex/bin/check disk', '--quiet', '$HOME'], cwd: '/home/alex', env: { MODE: 'brief' } },
        timeout_s: 30,
      },
    ],
    mutes: [{ source: 'github', key: 'pr:example-org/example-repo#12', until: '2026-10-12T12:00:00.000Z' }],
    wake_cap_per_day: 3,
    run_timeout_s: 120,
    ...over,
  })
