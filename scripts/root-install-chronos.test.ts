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
      expect(r.out).not.toMatch(/git clone|cloning/i)
      expect(r.out).not.toContain('github.com/treynortetik-creator/chronos')
      expect(JSON.parse(readFileSync(cfgOf(sb.home), 'utf8')).workspace).toBe(sb.agent)
      const jobs = jobsOf(sb.home).filter((j) => j.id.startsWith('talos-'))
      expect(jobs.length).toBeGreaterThan(0)
      // only the two zero-cost plain-command jobs run by themselves; every Claude job waits for the owner to enable it
      expect(enabledJobs(sb.home)).toEqual(['talos-weekly-snapshot', 'talos-weekly-wiki-lint'])
      expect(r.out).toMatch(/Chronos: +installed/)
      // the app's Schedules tab: a scheduler, never "No scheduler is installed"
      const s = schedules(sb)
      expect(s).not.toContain('No scheduler')
      expect(s).toMatch(/^Scheduler: .*\(chronos \d/m)
    },
    scaled(300_000),
  )

  it(
    'an agent made before Chronos came with Talos gets it on the next run, and keeps its tuned CLAUDE.md',
    () => {
      const { sb, first } = firstInstall(['--no-app', '--yes'])
      expect(first.code).toBe(0) // the harness's --no-chronos: an agent without Chronos
      expect(existsSync(cfgOf(sb.home))).toBe(false)
      const tuned = '# Tuned by Alex Example\nKeep replies short.\n'
      writeFileSync(join(sb.agent, 'CLAUDE.md'), tuned)
      const r = run(sb, ['--no-app', '--yes', '--no-load', '--with-chronos'], {}, { chronos: true })
      expect(r.code, r.out).toBe(0)
      expect(r.out.match(/Chronos always installs now/g)).toHaveLength(1) // --with-chronos does nothing any more
      expect(r.out).toContain('added to the existing agent')
      expect(readFileSync(recordOf(sb.home), 'utf8').trim()).toBe(BUNDLED)
      expect(JSON.parse(readFileSync(cfgOf(sb.home), 'utf8')).workspace).toBe(sb.agent)
      expect(enabledJobs(sb.home)).toEqual(['talos-weekly-snapshot', 'talos-weekly-wiki-lint'])
      expect(readFileSync(join(sb.agent, 'CLAUDE.md'), 'utf8')).toBe(tuned)
    },
    scaled(300_000),
  )

  it(
    'a Chronos flag on an agent whose Chronos is current is acted on, never dropped',
    () => {
      const { sb, first } = firstInstall(['--no-app', '--yes', '--no-load'], {}, { chronos: true })
      expect(first.code).toBe(0)
      const r = run(sb, ['--no-app', '--yes', '--no-load', '--set-chronos-workspace'], {}, { chronos: true })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('added to the existing agent')
      expect(r.out).toContain('--set-chronos-workspace')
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
      'a fresh install leaves it alone: no jobs, no hook, and says so and how to opt in',
      () => {
        const sb = sandbox()
        handMade(sb.home)
        const r = run(sb, ['--no-app', '--yes'], {}, { chronos: true })
        expect(r.code, r.out).toBe(0)
        untouched(sb.home, sb.agent)
        expect(r.out).toContain('--reinstall-chronos')
        expect(r.out).not.toMatch(/Chronos: +installed/)
      },
      scaled(300_000),
    )

    it(
      'so does a rerun, with a flag of another part too; a Chronos flag alone is refused and names the way',
      () => {
        const { sb, first } = firstInstall(['--no-app', '--yes'])
        expect(first.code).toBe(0)
        handMade(sb.home)
        const vault = run(sb, ['--no-app', '--yes', '--with-vault', join(sb.root, 'vault')], {}, { chronos: true })
        expect(vault.code, vault.out).toBe(0)
        const flag = run(sb, ['--no-app', '--yes', '--notify', 'talos'], {}, { chronos: true })
        expect(flag.code, flag.out).toBe(2)
        expect(flag.out).toContain('--reinstall-chronos')
        untouched(sb.home, sb.agent)
      },
      scaled(300_000),
    )

    it(
      "a record at a moved Talos checkout (its kit is there) counts as Talos's own: moved to this copy, not left on a dead folder",
      () => {
        const { sb, first } = firstInstall(['--no-app', '--yes', '--no-load'], {}, { chronos: true })
        expect(first.code).toBe(0)
        const oldTalos = join(sb.root, 'old-talos')
        mkdirSync(join(oldTalos, 'kit'), { recursive: true })
        writeFileSync(join(oldTalos, 'kit', 'install.sh'), '#!/bin/sh\n')
        mkdirSync(join(oldTalos, 'apps', 'chronos'), { recursive: true })
        writeFileSync(recordOf(sb.home), `${join(oldTalos, 'apps', 'chronos')}\n`)
        const r = run(sb, ['--no-app', '--yes', '--no-load'], {}, { chronos: true })
        expect(r.code, r.out).toBe(0)
        expect(readFileSync(recordOf(sb.home), 'utf8').trim()).toBe(BUNDLED)
        expect(r.out).toContain("running Chronos's installer")
        expect(r.out).not.toContain('left it alone')
      },
      scaled(300_000),
    )

    it(
      "a record at a folder that is gone (an unplugged disk), or at the owner's own path, is left alone by a plain rerun",
      () => {
        const { sb, first } = firstInstall(['--no-app', '--yes', '--no-load'], {}, { chronos: true })
        expect(first.code).toBe(0)
        const own = join(sb.root, 'my-chronos')
        mkdirSync(own)
        for (const at of [join(sb.root, 'unplugged', 'work', 'apps', 'chronos'), own]) {
          writeFileSync(recordOf(sb.home), `${at}\n`)
          const r = run(sb, ['--no-app', '--yes'], {}, { chronos: true })
          expect(r.code, r.out).toBe(0)
          expect(readFileSync(recordOf(sb.home), 'utf8').trim()).toBe(at)
          expect(r.out).not.toContain("running Chronos's installer")
          expect(r.out).toContain('--reinstall-chronos')
        }
      },
      scaled(300_000),
    )
  })
})
