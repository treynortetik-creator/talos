// Pure Heartbeat logic for the Schedules tab (HB5): outcome words, report lines, the job's config, mutes and setup.
import { HEARTBEAT_META_KEY, ScheduleChange } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import {
  blankSetup,
  configFromSetup,
  draftFromSetup,
  heartbeatView,
  metaWithMutes,
  newMute,
  outcomeOfRun,
} from '../../src/features/schedules/heartbeat/logic.ts'
import { hbConfig, hbJob } from './variants.ts'

const run = (status: string, summary?: string) => ({ status, ...(summary !== undefined ? { summary } : {}) }) as never

describe('outcomeOfRun', () => {
  it('a run that did not finish OK is never a quiet outcome, whatever its summary says', () => {
    for (const status of ['failed', 'timed_out', 'launch_stalled'])
      expect(outcomeOfRun(run(status, 'Nothing new'))).toMatchObject({ key: 'failed', tone: 'danger' })
    expect(outcomeOfRun(run('session_ended', 'Nothing new')).word).not.toBe('Nothing new')
  })

  it('a word from a newer Mac is a neutral "Unknown", never good news', () => {
    expect(outcomeOfRun(run('ok', 'Reticulating splines'))).toEqual({ key: 'unknown', word: 'Unknown', tone: 'muted' })
    expect(outcomeOfRun(run('ok')).word).toBe('Unknown')
    expect(outcomeOfRun(run('from_the_future', 'Nothing new')).word).toBe('Unknown')
  })
})

describe('heartbeatView', () => {
  it('a source kind from a newer Talos is skipped, counted, and makes the config not exact (no test, no edit)', () => {
    const meta = {
      [HEARTBEAT_META_KEY]: { ...hbConfig(), sources: [...hbConfig().sources, { id: 'cal', kind: 'calendar-v9' }] },
    }
    const v = heartbeatView({ meta } as never)
    expect(v).toMatchObject({ kind: 'config', skipped: 1, exact: false, hash: null })
  })
})

describe('metaWithMutes', () => {
  it('replaces only the mutes and keeps every other key, inside and beside the heartbeat', () => {
    const j = hbJob({ meta: { keep: { me: 1 }, [HEARTBEAT_META_KEY]: hbConfig() } as never })
    const r = metaWithMutes(j, [])
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.meta.keep).toEqual({ me: 1 })
    expect((r.meta[HEARTBEAT_META_KEY] as { mutes: unknown[] }).mutes).toEqual([])
    expect((r.meta[HEARTBEAT_META_KEY] as { sources: unknown[] }).sources).toHaveLength(3)
  })
  it('refuses a heartbeat it cannot write back whole (a newer source would be lost)', () => {
    const meta = {
      [HEARTBEAT_META_KEY]: { ...hbConfig(), sources: [...hbConfig().sources, { id: 'cal', kind: 'calendar-v9' }] },
    }
    expect(metaWithMutes({ meta } as never, []).ok).toBe(false)
  })
  it('a blank key mutes the whole source; a key mutes exactly that key', () => {
    expect(newMute('github', '  ', 7, 0)).toEqual({ source: 'github', until: '1970-01-08T00:00:00.000Z' })
    expect(newMute('github', ' k ', 1, 0)).toMatchObject({ key: 'k' })
  })
})

describe('setup', () => {
  const ok = () => ({ ...blankSetup(), threadId: 'heartbeat' })

  it('builds a valid config and a draft that is a valid create change, in shadow, with its own thread', () => {
    const b = configFromSetup(ok())
    expect(b.ok).toBe(true)
    if (!b.ok) return
    expect(b.config.mode).toBe('shadow')
    const draft = draftFromSetup(ok(), b.config, b.times, 'heartbeat')
    expect(draft.thread_id).toBe('heartbeat')
    expect(draft.runner).toBe('session')
    expect(ScheduleChange.safeParse({ op: 'create', draft }).success).toBe(true)
  })
})
