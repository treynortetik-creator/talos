// gate-reads: kit/* scripts/install-*.sh apps/chronos/*
import { existsSync, mkdirSync, readdirSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import {
  baks,
  cfgDir,
  chronosHome,
  claim,
  claimsOf,
  cloneFiles,
  editJson,
  hook,
  mine,
  oldMachine,
  owners,
  pausedMarks,
  REAL,
  read,
  record,
  refresh,
  tick,
  tickNow,
  tree,
} from './kit-chronos-old-clone-helpers.ts'
import { BUNDLED, cfgPath, loaded } from './root-install-sched-harness.ts'

describe('refresh-live.sh (the update) and the clone an older kit made', () => {
  it(
    'moves an UNCHANGED clone: tick, hook and record point at apps/chronos, what the owner has is untouched, the old clone stays intact',
    () => {
      const m = oldMachine()
      const before = owners(m)
      const clone = cloneFiles(m)
      const r = refresh(m)
      expect(r.code, r.out).toBe(0)
      expect(r.stdout).not.toContain(m.vendor) // no path in the line
      expect(record(m)).toBe(REAL)
      expect(tick(m.sb)).toContain(`${REAL}/bin/chronos-tick.sh`)
      expect(tick(m.sb)).not.toContain(m.vendor)
      expect(loaded(m.sb)).toContain('io.github.chronos.tick')
      expect(hook(m.sb)).toContain(join(REAL, 'hooks', 'chronos-session-start.py'))
      expect(hook(m.sb)).not.toContain(m.hookFile)
      expect(owners(m)).toEqual(before)
      expect(cloneFiles(m)).toEqual(clone) // never deleted, never edited
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(pausedMarks(m.sb)).not.toBe('') // the tick was loaded while new starts were held
    },
    scaled(300_000),
  )

  it(
    'a locally edited clone stays in use',
    () => {
      const m = oldMachine()
      mine(m)
      const planted = tick(m.sb)
      const r = refresh(m)
      expect(r.code, r.out).toBe(0)
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toBe(planted)
      expect(hook(m.sb)).toContain(m.hookFile)
    },
    scaled(300_000),
  )

  it(
    'a job that is running stops the move (nothing changes, nothing held), and it moves once the job is done: never two copies',
    () => {
      const m = oldMachine()
      claim(m, 'orchard-sweep')
      const planted = tick(m.sb)
      refresh(m)
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toBe(planted)
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(pausedMarks(m.sb)).toBe('')
      rmdirSync(join(chronosHome(m.sb), 'state', 'claim-orchard-sweep-2026-12-17'))
      const done = refresh(m)
      expect(done.code, done.out).toBe(0)
      expect(record(m)).toBe(REAL)
      expect(loaded(m.sb).filter((l) => l.endsWith('.tick'))).toHaveLength(1)
    },
    scaled(300_000),
  )

  it(
    "an owner's own pause stays: the marker is the same bytes after the move",
    () => {
      const m = oldMachine()
      const mark = join(chronosHome(m.sb), 'PAUSED')
      writeFileSync(mark, '')
      mkdirSync(join(chronosHome(m.sb), 'paused-jobs'), { recursive: true })
      writeFileSync(join(chronosHome(m.sb), 'paused-jobs', 'lantern-digest'), '')
      const r = refresh(m)
      expect(r.code, r.out).toBe(0)
      expect(record(m)).toBe(REAL)
      expect(existsSync(mark)).toBe(true)
      expect(read(mark)).toBe('')
      expect(existsSync(join(chronosHome(m.sb), 'paused-jobs', 'lantern-digest'))).toBe(true)
    },
    scaled(300_000),
  )

  it(
    'a job due during the move starts once afterwards: a tick under the hold claims nothing, the first tick after the move claims it exactly once',
    () => {
      const m = oldMachine()
      const r = refresh(m, { X56_PROBE: join(BUNDLED, 'bin', 'chronos-tick.sh') })
      expect(r.code, r.out).toBe(0)
      expect(claimsOf(m)).toBe(0) // the tick that ran while new starts were held claimed nothing
      expect(pausedMarks(m.sb)).toContain('io.github.chronos.tick.plist') // (it was loaded, and ran, under the hold)
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false) // and the hold is gone now
      tickNow(m)
      expect(claimsOf(m)).toBe(1) // the first tick after the move claims lantern-digest, once
      tickNow(m)
      expect(claimsOf(m)).toBe(1)
    },
    scaled(300_000),
  )
  it(
    'a write that fails after the first file was written puts every file back from its backup; the next update finishes the move',
    () => {
      const m = oldMachine()
      editJson(cfgPath(m.sb), (c) => {
        c.notify = join(m.vendor, 'examples', 'notify', 'macos.sh')
      })
      editJson(join(cfgDir(m), 'jobs.json'), (j) => {
        ;(j as unknown as Record<string, unknown>[])[0].command = join(m.vendor, 'examples', 'notify', 'telegram.sh')
      })
      const before = tree(cfgDir(m))
      const r = refresh(m, { CHRONOS_REPOINT_TEST_FAIL: 'after-first-write' })
      expect(r.out).toContain('settings could not be updated')
      expect(record(m)).toBe(m.vendor)
      const after = tree(cfgDir(m))
      expect(after['config.json']).toBe(before['config.json'])
      expect(after['jobs.json']).toBe(before['jobs.json'])
      expect(baks(m)).toHaveLength(2) // the backups stay
      expect(readdirSync(cfgDir(m)).filter((n) => n.includes('.tmp'))).toEqual([])
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(hook(m.sb)).toContain(m.hookFile) // the hook and the record come after the settings: untouched
      const again = refresh(m)
      expect(again.code, again.out).toBe(0)
      expect(record(m)).toBe(REAL)
      expect(JSON.parse(read(cfgPath(m.sb))).notify).toBe(join(REAL, 'examples', 'notify', 'macos.sh'))
    },
    scaled(300_000),
  )
})
