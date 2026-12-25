// gate-reads: kit/* scripts/install-*.sh apps/chronos/*
// The Chronos clone an older kit made, met by the kit installer and the root ./install.sh: the same rule as the update's
// (kit-chronos-old-clone-move.test.ts).
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import {
  baks,
  cfgDir,
  chronosHome,
  claim,
  cloneFiles,
  editJson,
  hook,
  kit,
  mine,
  OWNER,
  oldMachine,
  owners,
  pausedMarks,
  REAL,
  read,
  record,
  refresh,
  root,
  stubGit,
  tick,
  told,
  tree,
  UNKNOWN,
  WORDS,
} from './kit-chronos-old-clone-helpers.ts'
import { cfgPath } from './root-install-sched-harness.ts'

describe('kit/install.sh (a reinstall) and the clone an older kit made', () => {
  it(
    'moves an UNCHANGED clone with the one owner line, keeps what the owner has, and says nothing the second time',
    () => {
      const m = oldMachine()
      const before = owners(m)
      const clone = cloneFiles(m)
      const r = kit(m)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(OWNER)
      expect(r.out).not.toContain('is no longer used; remove it') // one line, not two
      expect(record(m)).toBe(REAL)
      expect(tick(m.sb)).toContain(`${REAL}/bin/chronos-tick.sh`)
      expect(hook(m.sb)).toContain(join(REAL, 'hooks', 'chronos-session-start.py'))
      expect(hook(m.sb)).not.toContain(m.hookFile)
      expect(owners(m)).toEqual(before)
      expect(cloneFiles(m)).toEqual(clone)
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(pausedMarks(m.sb)).not.toBe('')
      expect(kit(m).out).not.toContain(OWNER)
    },
    scaled(300_000),
  )

  it(
    'a CHANGED clone, or one git could not read, is left by the kit installer: told, no move',
    () => {
      const m = oldMachine()
      stubGit(m, 'status --porcelain')
      const blind = kit(m).out
      expect(blind).toContain(UNKNOWN('its git status could not be read'))
      expect(told(m)).toBe(false)
      stubGit(m, 'no-such-call')
      mine(m)
      const planted = tick(m.sb)
      const r = kit(m)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(WORDS('1 file edited'))
      expect(r.out).not.toContain(OWNER)
      expect(r.out).not.toContain('is no longer used') // it IS still the one in use
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toBe(planted)
      expect(hook(m.sb)).toContain(m.hookFile)
      expect(kit(m).out).not.toContain('This machine runs its own changed copy')
    },
    scaled(300_000),
  )
  it(
    'a running job makes the kit installer refuse with a line: nothing of Chronos changes, no hold left',
    () => {
      const m = oldMachine()
      claim(m, 'lantern-digest')
      const planted = tick(m.sb)
      const r = kit(m)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('A scheduled job is running, so the scheduler was not moved this time')
      expect(r.out).not.toContain(OWNER)
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toBe(planted)
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
    },
    scaled(300_000),
  )
  it(
    'the kit installer points a shipped notify script at apps/chronos too',
    () => {
      const m = oldMachine()
      const old = join(m.vendor, 'examples', 'notify', 'macos.sh')
      editJson(cfgPath(m.sb), (c) => {
        c.notify = old
      })
      const r = kit(m)
      expect(r.out).toContain(OWNER)
      expect(JSON.parse(read(cfgPath(m.sb))).notify).toBe(join(REAL, 'examples', 'notify', 'macos.sh'))
      expect(baks(m)).toHaveLength(1)
    },
    scaled(300_000),
  )
  it(
    'the kit installer: a settings write that fails ends the move with its reason, the files are back as they were, nothing stays held',
    () => {
      const m = oldMachine()
      editJson(cfgPath(m.sb), (c) => {
        c.notify = join(m.vendor, 'examples', 'notify', 'macos.sh')
      })
      editJson(join(cfgDir(m), 'jobs.json'), (j) => {
        ;(j as unknown as Record<string, unknown>[])[0].command = join(m.vendor, 'examples', 'notify', 'telegram.sh')
      })
      const before = tree(cfgDir(m))
      const r = kit(m, { CHRONOS_REPOINT_TEST_FAIL: 'after-first-write' })
      expect(r.out).toContain('settings could not be updated')
      expect(r.out).not.toContain('can be deleted')
      const after = tree(cfgDir(m))
      expect(after['config.json']).toBe(before['config.json'])
      expect(after['jobs.json']).toBe(before['jobs.json'])
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
    },
    scaled(300_000),
  )
  it(
    'a session hook that could not be re-pointed gets no "can be deleted"',
    () => {
      const m = oldMachine()
      writeFileSync(join(m.sb.agent, '.claude', 'settings.json'), '{ not json')
      const r = kit(m)
      expect(r.out).not.toContain('can be deleted')
      expect(r.out).not.toContain(OWNER)
    },
    scaled(300_000),
  )
  it(
    'the kit installer killed (TERM) between the hold and the release leaves no pause behind',
    () => {
      const m = oldMachine()
      writeFileSync(join(m.sb.root, 'term-on-bootstrap'), 'kit/install.sh')
      const r = kit(m)
      expect(r.code, r.out).not.toBe(0)
      expect(pausedMarks(m.sb)).not.toBe('') // it was killed while holding
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
    },
    scaled(300_000),
  )
  it(
    'the update killed (TERM) between the hold and the release leaves no pause behind',
    () => {
      const m = oldMachine()
      writeFileSync(join(m.sb.root, 'term-on-bootstrap'), 'refresh-live.sh')
      const r = refresh(m)
      expect(r.code, r.out).not.toBe(0)
      expect(pausedMarks(m.sb)).not.toBe('')
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
    },
    scaled(300_000),
  )
})

describe('the root ./install.sh and the clone an older kit made', () => {
  it(
    'leaves a CHANGED clone: told once, no move, silent after',
    () => {
      const m = oldMachine()
      writeFileSync(join(m.vendor, 'README.md'), 'mine\n')
      const planted = tick(m.sb)
      const r = root(m)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(WORDS('1 file edited'))
      expect(r.out).not.toContain(OWNER)
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toBe(planted)
      expect(hook(m.sb)).toContain(m.hookFile)
      expect(r.out).toContain('left as it is (your own changed copy)')
      const again = root(m)
      expect(again.out).not.toMatch(/runs its own changed copy/i)
      expect(again.out).toContain('left as it is (your own changed copy)')
    },
    scaled(600_000),
  )
  it(
    'a running job, "not moved yet": no "added" and no "installed", and the next run moves it',
    () => {
      const m = oldMachine()
      claim(m, 'x')
      const r = root(m)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(
        'not moved yet: a scheduled job was running (or it could not be checked). Run ./install.sh again when it has finished',
      )
      expect(r.out).not.toMatch(/added to the existing agent:.*Chronos/)
      expect(r.out).not.toContain('installed; its jobs are off')
      expect(record(m)).toBe(m.vendor)
      spawnSync('rmdir', [join(chronosHome(m.sb), 'state', 'claim-x-2026-12-17')])
      const again = root(m)
      expect(again.out).toContain(OWNER)
      expect(again.out).not.toContain('not moved yet')
    },
    scaled(600_000),
  )
})
