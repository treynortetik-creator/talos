// Chronos with every install (the owner, 2026-11-19: "Chronos runs with Talos every time"). The root ./install.sh sets it up on
// a Mac by default from the copy in this repository (apps/chronos): no clone of the frozen chronos repository, no flag. The
// Claude jobs are registered off. Schedules finds it, so a fresh Mac never says "No scheduler". --no-chronos stays, as a test
// switch only.
// gate-reads: install.sh kit/* apps/chronos/* scripts/install-*.sh apps/bridge/src/schedules/*
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { firstInstall, REPO, run, sandbox } from './root-install-harness.ts'

const BUNDLED = join(REPO, 'apps', 'chronos')
const cfgOf = (home: string) => join(home, '.config', 'chronos', 'config.json')
const recordOf = (home: string) => join(home, '.config', 'talos', 'chronos-dir')
type Job = { id: string; enabled?: boolean }
const jobsOf = (home: string) =>
  JSON.parse(readFileSync(join(home, '.config', 'chronos', 'jobs.json'), 'utf8')) as Job[]
const enabledJobs = (home: string) =>
  jobsOf(home)
    .filter((j) => j.enabled)
    .map((j) => j.id)
    .sort()

/** What `talos-app schedules` says on this install: the bridge's own discovery, as the app's Schedules tab gets it. */
function schedules(sb: ReturnType<typeof sandbox>): string {
  const r = spawnSync(
    join(sb.bin, 'bun'),
    ['--no-env-file', join(REPO, 'apps', 'bridge', 'src', 'cli.ts'), 'schedules'],
    {
      encoding: 'utf8',
      cwd: sb.home,
      env: { PATH: sb.bin, HOME: sb.home, TALOS_APP_HOME: join(sb.home, '.config', 'talos', 'app') },
      timeout: 60_000,
    },
  )
  return `${r.stdout}${r.stderr}`
}

describe('root install.sh: Chronos comes with Talos', () => {
  it(
    'a fresh Mac install sets up the bundled Chronos with the Claude jobs off, and Schedules finds it',
    () => {
      const { sb, first: r } = firstInstall(['--no-app', '--yes', '--no-load'], {}, { chronos: true })
      expect(r.code, r.out).toBe(0)
      // from this repository's copy, never a clone of the frozen repository
      expect(readFileSync(recordOf(sb.home), 'utf8').trim()).toBe(BUNDLED)
      expect(JSON.parse(readFileSync(cfgOf(sb.home), 'utf8')).workspace).toBe(sb.agent)
      const jobs = jobsOf(sb.home).filter((j) => j.id.startsWith('talos-'))
      expect(jobs.length).toBeGreaterThan(0)
      // only the two zero-cost plain-command jobs run by themselves; every Claude job waits for the owner to enable it
      expect(enabledJobs(sb.home)).toEqual(['talos-weekly-snapshot', 'talos-weekly-wiki-lint'])
      // the app's Schedules tab: a scheduler, never "No scheduler is installed"
      const s = schedules(sb)
      expect(s).not.toContain('No scheduler')
      expect(s).toMatch(/^Scheduler: .*\(chronos \d/m)
    },
    scaled(300_000),
  )

  describe("a Chronos that is not Talos's own is never taken over without --reinstall-chronos", () => {
    const MINE_CFG = '{"workspace": "/somewhere/else", "notify": ""}\n'
    const MINE_JOBS = '[{"id": "mine", "enabled": true, "schedule": "0 9 * * *", "command": "echo hi"}]\n'
    const handMade = (home: string) => {
      mkdirSync(join(home, '.config', 'chronos'), { recursive: true })
      writeFileSync(cfgOf(home), MINE_CFG)
      writeFileSync(join(home, '.config', 'chronos', 'jobs.json'), MINE_JOBS)
    }
    const untouched = (home: string, agent: string) => {
      expect(readFileSync(cfgOf(home), 'utf8')).toBe(MINE_CFG)
      expect(readFileSync(join(home, '.config', 'chronos', 'jobs.json'), 'utf8')).toBe(MINE_JOBS)
      expect(existsSync(recordOf(home))).toBe(false)
      expect(readFileSync(join(agent, '.claude', 'settings.json'), 'utf8')).not.toContain('chronos-session-start.py')
    }

    it(
      'a fresh install leaves it alone: no jobs, no hook',
      () => {
        const sb = sandbox()
        handMade(sb.home)
        const r = run(sb, ['--no-app', '--yes'], {}, { chronos: true })
        expect(r.code, r.out).toBe(0)
        untouched(sb.home, sb.agent)
      },
      scaled(300_000),
    )
  })
})
