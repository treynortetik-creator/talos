// talos-app doctor's scheduler timer row: a warning when jobs are on and the launchd timer is missing or not loaded (a Mac set up
// from a copy of the owner's folders), with a command that works for whose Chronos it is. Never the real launchctl.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '../src/cli-main.ts'
import { schedulerTimerCheck } from '../src/doctor-scheduler.ts'
import type { ToolRun } from '../src/schedules/restart-tick.ts'
import { REPO_DIR } from '../src/version.ts'

const NOW = Date.parse('2026-12-21T12:00:00Z')
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const says =
  (status: number | null, stderr = ''): ToolRun =>
  async () => ({ status, stdout: '', stderr })
const LOADED = says(0)
const UNKNOWN_TO_LAUNCHD = says(113, 'Could not find service "io.github.chronos.tick" in domain for user gui: 501')

function mac(o: { jobs?: unknown; record?: string; timer?: boolean; files?: Record<string, string> } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'talos-doc-sched-'))
  made.push(home)
  const put = (rel: string, body: string) => {
    mkdirSync(join(home, rel, '..'), { recursive: true })
    writeFileSync(join(home, rel), body)
  }
  put('.config/chronos/config.json', '{"workspace": "~/talos-agent", "jobs_file": "~/.config/chronos/jobs.json"}')
  put('.config/chronos/jobs.json', JSON.stringify(o.jobs ?? [{ id: 'talos-weekly-snapshot', enabled: true }]))
  if (o.record !== '') put('.config/talos/chronos-dir', `${o.record ?? join(REPO_DIR, 'apps', 'chronos')}\n`)
  if (o.timer) put('Library/LaunchAgents/io.github.chronos.tick.plist', '<plist/>')
  for (const [f, body] of Object.entries(o.files ?? {})) put(f, body)
  return home
}
const check = (
  home: string,
  run: ToolRun | undefined = UNKNOWN_TO_LAUNCHD,
  platform: NodeJS.Platform = 'darwin',
  scheduler: 'off' | 'auto' = 'auto',
) =>
  schedulerTimerCheck({ userHome: home, chronosConfig: undefined, scheduler } as never, {
    platform,
    now: NOW,
    raw: {},
    run,
  })

describe('doctor: scheduler timer', () => {
  test('jobs are on and the timer is not on this Mac: a warning with the plain install command', async () => {
    const c = await check(mac())
    expect(c?.level).toBe('warn')
    expect(c?.detail).toContain('1 scheduled job is on')
    expect(c?.detail).toContain('timer is not on this Mac')
    expect(c?.detail).toEndWith('./install.sh in your Talos folder')
  })

  test('the timer file is there but launchd has not loaded it: a warning, and the command that loads it', async () => {
    const c = await check(mac({ timer: true }))
    expect(c?.level).toBe('warn')
    expect(c?.detail).toContain('has not loaded')
    // a plain ./install.sh leaves a timer file that is there alone, so it would not load it
    expect(c?.detail).toContain('./install.sh --reinstall-chronos')
  })

  test('there and loaded: ok', async () => {
    expect((await check(mac({ timer: true }), LOADED))?.level).toBe('ok')
  })

  test('talos-app doctor prints the row', async () => {
    const home = mac()
    const out: string[] = []
    const app = join(home, '.config', 'talos', 'app')
    mkdirSync(app, { recursive: true, mode: 0o700 })
    await runCli(
      ['doctor', '--json', '--agent-dir', home],
      { isTerminal: false, out: (l: string) => out.push(l), err: () => {}, now: () => NOW } as never,
      { HOME: home, TALOS_APP_HOME: app },
      { platform: 'darwin', launchctl: UNKNOWN_TO_LAUNCHD, processes: () => [] },
    )
    const row = (JSON.parse(out.join('\n')) as { checks: { name: string; level: string }[] }).checks.find(
      (c) => c.name === 'scheduler timer',
    )
    expect(row?.level).toBe('warn')
  })
})
