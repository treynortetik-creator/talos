// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts, commit e783df70 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// A thread's own cron jobs (/loop, CronCreate) live only in its child, so a park would end them silently. The CLI's Stop hook says,
// at the end of every turn, which of them will wake the session later (`session_crons`); the runner keeps that as `rec.hasCrons`
// and does not park an idle thread while any is live. The settings' own Stop hooks still run first.
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import type { Rec } from './rec.ts'

export function withCronWatch(options: Options, rec: Pick<Rec, 'hasCrons'>, live: () => boolean): Options {
  rec.hasCrons = false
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
              if (live() && input.hook_event_name === 'Stop' && input.session_crons)
                rec.hasCrons = input.session_crons.length > 0
              return {}
            },
          ],
        },
      ],
    },
  }
}
