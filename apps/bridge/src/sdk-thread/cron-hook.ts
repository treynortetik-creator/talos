// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts, commit e783df70 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// A thread's own cron jobs (/loop, CronCreate) live only in its child, so a park would end them silently. The CLI's Stop hook says,
// at the end of every turn, which of them will wake the session later (`session_crons`); the runner keeps that as `rec.hasCrons`
// and does not park an idle thread while any is live. The settings' own Stop hooks still run first.
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import type { Rec } from './rec.ts'

/** A one-shot of the session's own (ScheduleWakeup) and when it fires (ms). */
export type OwnTimer = { id: string; at: number }

/** The fire time a one-shot's cron line names, minute and day; one that names none counts as due now. */
export function timerAt(schedule: string, now: number): number {
  const m = /^(\d+) (\d+) (\d+) (\d+) /.exec(`${schedule} `)
  if (!m) return now
  const [minute, hour, day, month] = m.slice(1).map(Number) as [number, number, number, number]
  const on = (year: number) => new Date(year, month - 1, day, hour, minute).getTime()
  const year = new Date(now).getFullYear()
  return on(year) < now - 24 * 3600_000 ? on(year + 1) : on(year)
}

export function withCronWatch(options: Options, rec: Pick<Rec, 'hasCrons' | 'timers'>, live: () => boolean): Options {
  rec.hasCrons = false
  rec.timers = undefined // a resumed session gets its own back, and names them at the end of its first turn
  return {
    ...options,
    hooks: {
      ...options.hooks,
      Stop: [
        ...(options.hooks?.Stop ?? []),
        {
          hooks: [
            async (input) => {
              // a report without the field says nothing about the jobs: what was known stays
              if (live() && input.hook_event_name === 'Stop' && input.session_crons) {
                rec.hasCrons = input.session_crons.length > 0
                rec.timers = input.session_crons
                  .filter((c) => c.recurring === false)
                  .map((c) => ({ id: c.id, at: timerAt(c.schedule, Date.now()) }))
              }
              return {}
            },
          ],
        },
      ],
    },
  }
}
