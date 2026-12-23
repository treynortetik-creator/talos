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

// The osascript back end cannot run here, so a fake one runs the adapter's own script in node with a made-up Calendar that
// applies the date query the script sends, as Calendar does.
function fakeCalendar() {
  const bin = mkdtempSync(join(tmpdir(), 'wf-jxa-'))
  writeFileSync(
    join(bin, 'fake.cjs'),
    `const ev = (title, start, allDay) => ({ summary: () => title, uid: () => title, startDate: () => new Date(start), alldayEvent: () => allDay })
const list = [ev('Yesterday', '2026-10-06T00:00:00', true), ev('Late last night', '2026-10-06T14:59:00Z', false),
  ev('Rent due', '2026-10-07T00:00:00', true), ev('Board call', '2026-10-07T18:00:00Z', false),
  ev('Late call', '2026-10-08T01:30:00Z', false), ev('Last day', '2026-10-14T00:00:00', true), ev('Too late', '2026-10-15T00:00:00', true)]
const ops = { _greaterThan: (a, b) => a > b, _greaterThanEquals: (a, b) => a >= b, _lessThan: (a, b) => a < b, _lessThanEquals: (a, b) => a <= b }
const meets = (e, { startDate }) => Object.entries(startDate).every(([op, at]) => ops[op](e.startDate().getTime(), at.getTime()))
const events = { whose: (q) => () => list.filter((e) => q._and.every((c) => meets(e, c))) }
const script = require('node:fs').readFileSync(0, 'utf8')
const run = new Function('Application', script + '; return run')(() => ({ calendars: () => [{ events }] }))
console.log(run(process.argv.slice(-2)))
`,
  )
  writeFileSync(
    join(bin, 'osascript'),
    `#!/usr/bin/env bash\nexec "${process.execPath}" "${join(bin, 'fake.cjs')}" "$@"\n`,
  )
  writeFileSync(join(bin, 'uname'), '#!/usr/bin/env bash\necho Darwin\n')
  for (const f of ['osascript', 'uname']) chmodSync(join(bin, f), 0o755)
  return `${bin}:/usr/bin:/bin`
}
const ADAPTER = join(KIT, 'scripts/watcher-adapters/macos-calendar.sh')

test('the osascript back end prints a timed event as an instant and an all-day event as its local date', () => {
  const PATH = fakeCalendar()
  const out = (TZ: string) => {
    const r = spawnSync('bash', [ADAPTER], {
      encoding: 'utf8',
      env: { ...process.env, PATH, TZ, WATCHER_FROM: '2026-10-06', WATCHER_TO: '2026-10-15' },
    })
    expect(r.stderr).toBe('')
    return JSON.parse(r.stdout).map((e: { start: string; all_day: boolean }) => [e.start, e.all_day])
  }
  expect(out('America/Chicago')).toEqual([
    ['2026-10-06T14:59:00Z', false],
    ['2026-10-07', true],
    ['2026-10-07T18:00:00Z', false],
    ['2026-10-08T01:30:00Z', false],
    ['2026-10-14', true],
  ])
  expect(out('Asia/Tokyo')).toEqual([
    ['2026-10-06T14:59:00Z', false],
    ['2026-10-07', true],
    ['2026-10-07T18:00:00Z', false],
    ['2026-10-08T01:30:00Z', false],
    ['2026-10-14', true],
  ])
})

test('an all-day event of today, first seen today, is not new after a flight west (osascript back end)', () => {
  const PATH = fakeCalendar()
  const home = mkdtempSync(join(tmpdir(), 'wf-west-'))
  const config = join(home, 'watcher.json')
  writeFileSync(
    config,
    JSON.stringify({ calendar: { type: 'command', command: `bash '${ADAPTER}'` }, deadlines: false }),
  )
  const checkIn = (now: string, TZ: string) => {
    const r = spawnSync('python3', [join(KIT, 'scripts/watcher.py'), '--job', 'am'], {
      encoding: 'utf8',
      env: {
        PATH,
        HOME: home,
        TZ,
        XDG_STATE_HOME: home,
        TALOS_HOME: home,
        TALOS_WATCHER_CONFIG: config,
        TALOS_WATCHER_NOW: now,
      },
    })
    return r.stdout + r.stderr
  }
  expect(checkIn('2026-10-07T01:00:00Z', 'Asia/Tokyo')).toBe('')
  expect(checkIn('2026-10-07T04:30:00Z', 'America/Chicago')).toBe('') // 23:30 on the 6th there
})
