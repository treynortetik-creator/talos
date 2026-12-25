// gate-reads: kit/* scripts/install-*.sh apps/chronos/*
// The Chronos clone an older kit made is moved onto apps/chronos only when nobody changed it, by ONE shared rule (apps/chronos/old-clone.sh:
// kit-chronos-old-clone-rule.test.ts). Here: the update (refresh-live.sh). A changed clone is never moved; the owner is told once what is different.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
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
  commitInClone,
  editJson,
  hook,
  KEEP,
  type Machine,
  makeOldMachine,
  mine,
  OWNER,
  oldMachine,
  owners,
  pausedMarks,
  REAL,
  read,
  record,
  refresh,
  stubGit,
  tick,
  tickNow,
  told,
  tree,
  UNKNOWN,
  WORDS,
} from './kit-chronos-old-clone-helpers.ts'
import { BUNDLED, cfgPath, flagOn, loaded, macSandbox, recordPath } from './root-install-sched-harness.ts'
import { spaceFreeTmp } from './space-free-tmp.ts'

describe('refresh-live.sh (the update) and the clone an older kit made', () => {
  it(
    'moves an UNCHANGED clone: tick, hook and record point at apps/chronos, what the owner has is untouched, the old clone stays, one plain line, silent after',
    () => {
      const m = oldMachine()
      const before = owners(m)
      const clone = cloneFiles(m)
      const r = refresh(m)
      expect(r.code, r.out).toBe(0)
      expect(r.stdout.trim()).toBe(OWNER)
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
      const again = refresh(m)
      expect(again.stdout).toBe('')
      expect(record(m)).toBe(REAL)
    },
    scaled(300_000),
  )

  it(
    'a CHANGED clone is not moved: told once with what changed, silent the second time, and what nobody sees is not "told"',
    () => {
      const m = oldMachine()
      mine(m)
      const planted = tick(m.sb)
      // the Mac's own auto-update writes to a log: it says it, and records nothing
      expect(refresh(m, { CHRONOS_OLD_CLONE_UNSEEN: '1' }).stdout.trim()).toBe(WORDS('1 file edited'))
      expect(told(m)).toBe(false)
      const r = refresh(m) // the first run a person sees
      expect(r.code, r.out).toBe(0)
      expect(r.stdout.trim()).toBe(WORDS('1 file edited'))
      expect(told(m)).toBe(true)
      expect(refresh(m).stdout).toBe('')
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
      const r = refresh(m)
      expect(r.stdout).toContain("The scheduler wasn't updated this time (a job was running)")
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toBe(planted)
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(pausedMarks(m.sb)).toBe('')
      spawnSync('rmdir', [join(chronosHome(m.sb), 'state', 'claim-orchard-sweep-2026-12-17')])
      const done = refresh(m)
      expect(done.stdout.trim()).toBe(OWNER)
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
      expect(r.stdout.trim()).toBe(OWNER)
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
      expect(r.stdout.trim()).toBe(OWNER)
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
    'a move that stopped after the record (the tick still names the clone) is done again',
    () => {
      const m = oldMachine()
      writeFileSync(recordPath(m.sb), `${REAL}\n`)
      const r = refresh(m)
      expect(r.stdout.trim()).toBe(OWNER)
      expect(tick(m.sb)).toContain(`${REAL}/bin/chronos-tick.sh`)
      expect(tick(m.sb)).not.toContain(m.vendor)
      expect(record(m)).toBe(REAL)
      expect(refresh(m).stdout).toBe('')
    },
    scaled(300_000),
  )

  it(
    'a launchd that refuses the new tick leaves the old one in place: record and hook unchanged, nothing held, a plain line',
    () => {
      const m = oldMachine()
      flagOn(m.sb, 'fail-bootstrap-tick')
      const r = refresh(m)
      expect(r.stdout).toContain("The scheduler didn't finish updating")
      expect(r.stdout).not.toContain(OWNER)
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toContain(`${m.vendor}/bin/chronos-tick.sh`)
      expect(hook(m.sb)).toContain(m.hookFile)
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(loaded(m.sb).filter((l) => l.endsWith('.tick')).length).toBeLessThanOrEqual(1)
    },
    scaled(300_000),
  )

  it(
    'a setting on a file that is NOT shipped is left, and the keep-the-old-copy line replaces the delete line',
    () => {
      const m = oldMachine()
      commitInClone(m, join('examples', 'x.py'), 'print(1)\n')
      const old = join(m.vendor, 'examples', 'x.py')
      editJson(cfgPath(m.sb), (c) => {
        c.notify = old
      })
      expect(refresh(m).stdout.trim()).toBe(KEEP)
      expect(record(m)).toBe(REAL)
      expect(JSON.parse(read(cfgPath(m.sb))).notify).toBe(old)
    },
    scaled(300_000),
  )
  it(
    'a notify script that is the shipped file is pointed at apps/chronos (backup kept, JSON otherwise the same), and the normal line is said',
    () => {
      const m = oldMachine()
      const old = join(m.vendor, 'examples', 'notify', 'macos.sh')
      editJson(cfgPath(m.sb), (c) => {
        c.notify = old
      })
      const raw = read(cfgPath(m.sb))
      const r = refresh(m)
      expect(r.stdout.trim()).toBe(OWNER)
      const now = read(cfgPath(m.sb))
      expect(JSON.parse(now).notify).toBe(join(REAL, 'examples', 'notify', 'macos.sh'))
      expect(now).toBe(raw.split(old).join(join(REAL, 'examples', 'notify', 'macos.sh'))) // same keys, same order, same layout
      expect(baks(m)).toHaveLength(1)
      expect(read(join(cfgDir(m), baks(m)[0] as string))).toBe(raw)
      expect(readdirSync(cfgDir(m)).filter((n) => n.includes('.tmp'))).toEqual([])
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
      expect(r.stdout).toContain("The scheduler didn't finish updating (its settings could not be updated)")
      expect(record(m)).toBe(m.vendor)
      const after = tree(cfgDir(m))
      expect(after['config.json']).toBe(before['config.json'])
      expect(after['jobs.json']).toBe(before['jobs.json'])
      expect(baks(m)).toHaveLength(2) // the backups stay
      expect(readdirSync(cfgDir(m)).filter((n) => n.includes('.tmp'))).toEqual([])
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(hook(m.sb)).toContain(m.hookFile) // the hook and the record come after the settings: untouched
      const again = refresh(m)
      expect(again.stdout.trim()).toBe(OWNER)
      expect(record(m)).toBe(REAL)
      expect(JSON.parse(read(cfgPath(m.sb))).notify).toBe(join(REAL, 'examples', 'notify', 'macos.sh'))
    },
    scaled(300_000),
  )
  // a temp folder behind a link (macOS: /var is a link to /private/var)
  it(
    'a Desktop checkout is still seen as under Desktop when the home path goes through a link: the setting names the ~/.local/share/chronos copy',
    () => {
      // the whole machine lives under a linked folder, as every macOS temp HOME does; pwd -P then gives the other spelling
      // space-free: the sandbox moves off a spaced temp folder (root-install-sched-harness), which would leave the link behind
      const realRoot = mkdtempSync(join(spaceFreeTmp(), 'x56-real-'))
      const link = `${realRoot}-link`
      symlinkSync(realRoot, link)
      const was = process.env.TMPDIR
      process.env.TMPDIR = link
      let m: Machine
      try {
        m = makeOldMachine(macSandbox())
      } finally {
        if (was === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = was
      }
      expect(m.sb.home.startsWith(link)).toBe(true)
      const desk = join(m.sb.home, 'Desktop', 'talos', 'apps', 'chronos')
      cpSync(BUNDLED, desk, {
        recursive: true,
        filter: (p) => !p.includes('/tests') && !p.includes('__pycache__'),
      })
      editJson(cfgPath(m.sb), (c) => {
        c.notify = join(m.vendor, 'examples', 'notify', 'macos.sh')
      })
      const r = refresh(m, {}, join(desk, 'refresh-live.sh'))
      expect(r.stdout.trim(), r.out).toBe(OWNER)
      const notify = JSON.parse(read(cfgPath(m.sb))).notify as string
      expect(notify).not.toContain('Desktop')
      expect(notify).toBe(join(m.sb.home, '.local', 'share', 'chronos', 'examples', 'notify', 'macos.sh'))
    },
    scaled(300_000),
  )
  it(
    'an update repairs a move whose agent hook still names the old clone',
    () => {
      const m = oldMachine()
      expect(refresh(m).stdout.trim()).toBe(OWNER)
      const sp = join(m.sb.agent, '.claude', 'settings.json')
      writeFileSync(sp, read(sp).split(join(REAL, 'hooks')).join(join(m.vendor, 'hooks')))
      expect(hook(m.sb)).toContain(m.hookFile)
      expect(refresh(m).stdout).toBe('') // nothing moved now: nothing about deleting
      expect(hook(m.sb)).not.toContain(m.hookFile)
      expect(refresh(m).stdout).toBe('')
    },
    scaled(300_000),
  )
  it(
    'git that cannot answer: says it could not check, every time, records nothing, moves nothing, and moves once git answers',
    () => {
      const m = oldMachine()
      stubGit(m, 'status --porcelain')
      for (let i = 0; i < 2; i++) expect(refresh(m).stdout.trim()).toBe(UNKNOWN('its git status could not be read'))
      expect(told(m)).toBe(false)
      expect(record(m)).toBe(m.vendor)
      stubGit(m, 'no-such-call')
      expect(refresh(m).stdout.trim()).toBe(OWNER)
    },
    scaled(300_000),
  )
})
