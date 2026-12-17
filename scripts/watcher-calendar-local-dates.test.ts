// watcher.py hands the calendar command WATCHER_FROM/TO as local dates in the display zone (not the UTC date), so on a
// US evening the macOS adapter still returns tonight's events: they get their soon alert and are not reported cancelled.
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'

const KIT = resolve(import.meta.dirname, '..', 'kit')

function rig() {
  const sb = mkdtempSync(join(tmpdir(), 'wf-'))
  const agent = join(sb, 'agent')
  mkdirSync(join(agent, 'scripts'), { recursive: true })
  cpSync(join(KIT, 'scripts'), join(agent, 'scripts'), { recursive: true })
  cpSync(join(KIT, 'hooks'), join(agent, 'hooks'), { recursive: true })
  writeFileSync(join(agent, '.talos-version'), 'layout=1\n')
  // a fake icalBuddy that answers like the real one: only events on or after the eventsFrom: date (a local date)
  const bin = join(sb, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'icalBuddy'),
    `#!/usr/bin/env bash
from=""; for a in "$@"; do case "$a" in eventsFrom:*) from="\${a#eventsFrom:}";; esac; done
if [[ ! "2026-12-17" < "$from" ]]; then printf '@@Dinner with Sam\\n    2026-12-17 at 20:00 - 22:00\\n'; fi
printf '@@Standup\\n    2026-12-18 at 09:00 - 09:15\\n'
`,
  )
  chmodSync(join(bin, 'icalBuddy'), 0o755)
  const cfg = join(sb, 'watcher.json')
  writeFileSync(
    cfg,
    JSON.stringify({
      timezone: 'America/Chicago',
      deadlines: false,
      calendar: { type: 'command', command: 'bash {{TALOS_HOME}}/scripts/watcher-adapters/macos-calendar.sh' },
    }),
  )
  const run = (nowIso: string, dry = true) =>
    spawnSync('python3', [join(agent, 'scripts', 'watcher.py'), ...(dry ? ['--dry-run'] : [])], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TZ: 'America/Chicago',
        HOME: join(sb, 'home'),
        XDG_STATE_HOME: join(sb, 'state'),
        TALOS_WATCHER_CONFIG: cfg,
        TALOS_WATCHER_NOW: nowIso,
        TALOS_NOTIFY_CMD: 'true',
      },
    })
  return { run }
}

test('at 17:30 local the 20:00 dinner is seen (control)', () => {
  expect(rig().run('2026-12-17T17:30:00-06:00').stdout).toContain('20:00 Dinner with Sam')
})

test('at 18:30 local (00:30 UTC next day) the 20:00 dinner still gets its soon alert', () => {
  expect(rig().run('2026-12-17T18:30:00-06:00').stdout).toContain('20:00 Dinner with Sam')
})

test('an event seen at 17:00 is not reported cancelled at 18:30 local', () => {
  const { run } = rig()
  expect(run('2026-12-17T17:00:00-06:00', false).status).toBe(0)
  expect(run('2026-12-17T18:30:00-06:00').stdout).not.toContain('Cancelled: Dinner')
})
