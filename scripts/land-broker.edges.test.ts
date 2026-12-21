// Part of what was land-broker.test.ts (helpers: land-broker-helpers.ts).
import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { killPid } from '../packages/testkit/src/pid-guard.ts'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import {
  BROKER,
  changeHelperOnMain,
  dirs,
  fixture,
  startBroker,
  T0,
  touchLine,
  waitForFile,
} from './land-broker-helpers'
import { FAKE } from './personal-watch-fixture'
import { spaceFreeTmp } from './space-free-tmp.ts'

describe('land-broker.sh: the pinned checkout', () => {
  it('runs every helper from a checkout of origin/main that is reset each pass: an edit in the session checkout, or in the pin, is not used', () => {
    const f = fixture()
    // the folder a session edits: a helper that refuses everything
    writeFileSync(join(f.repo, 'scripts/verified-trailer.sh'), '#!/bin/bash\nexit 1\n')
    f.ready('p1', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 })
    let r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
    const pin = f.p('wt/broker-pin')
    expect(f.ok(pin, 'merge-base', '--is-ancestor', 'HEAD', f.mainSha())).toBe('') // a checkout of origin's main (at the start of the pass)
    // the pin scribbled on: a changed helper, an extra file, an ignored file: all gone at the next pass
    writeFileSync(join(pin, 'scripts/verified-trailer.sh'), '#!/bin/bash\nexit 1\n')
    writeFileSync(join(pin, 'scripts/extra.sh'), 'x\n')
    writeFileSync(join(pin, 'scripts/personal-denylist.txt'), 'rule\n')
    f.ready('p2', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 + 1 })
    r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED', 'LANDED'])
    expect(existsSync(join(pin, 'scripts/extra.sh'))).toBe(false)
    expect(existsSync(join(pin, 'scripts/personal-denylist.txt'))).toBe(false)
    expect(f.ok(pin, 'status', '--porcelain', '--ignored')).toBe('')
  })

  it('a helper that landed on main is the one used at the next pass', async () => {
    const f = fixture()
    changeHelperOnMain(f, 'verified-trailer.sh', 'exit 1 # main now refuses every trailer')
    f.ready('p3', { 'apps/web/src/b.ts': 'b\n' })
    f.run()
    expect(f.results().map((x) => x.verdict)).toEqual(['REFUSED'])
    expect(f.results()[0]?.text).toContain('Verified: trailer')
  })

  it('a pin that cannot be made or is not this repository means the pass does nothing (never the session checkout)', () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('p4', { 'apps/web/src/b.ts': 'b\n' })
    mkdirSync(f.p('wt/broker-pin'), { recursive: true }) // a folder that is not a checkout of this repository
    const r = f.run()
    expect(r.code).toBe(1)
    expect(f.results()).toEqual([])
    expect(f.gateRuns()).toEqual([])
    expect(f.mainSha()).toBe(before)
    expect(readFileSync(f.p('state/last-pass'), 'utf8')).toContain('not a checkout of this repository')
    expect(f.brokerLog()).toContain('nothing runs')
  })

  it('a ready ref named pin is skipped (its worktree folder would be the pin)', () => {
    const f = fixture()
    f.ready('pin', { 'apps/web/src/b.ts': 'b\n' })
    f.run()
    expect(f.results()).toEqual([])
    expect(f.brokerLog()).toContain('skipped a ready ref')
  })
})

describe('land-broker.sh: TERM and INT in each window', () => {
  const term = (child: { pid?: number }) => killPid(child.pid, 'SIGTERM')

  it('during the scan: the pass stops there, the ref is INTERRUPTED (not REFUSED, nothing posted), the next ref is not started, the next pass lands both', async () => {
    const f = fixture()
    changeHelperOnMain(
      f,
      'check-ref-personal.sh',
      `touch "$STUB_CTL/scan-started"; n=0; while [ -f "$STUB_CTL/scan-hold" ] && [ $n -lt 600 ]; do sleep 0.1; n=$((n + 1)); done`,
    )
    const before = f.mainSha()
    f.ready('s1', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 })
    f.ready('s2', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 + 1 })
    writeFileSync(join(f.ctl, 'scan-hold'), '')
    const b = startBroker(f)
    await waitForFile(join(f.ctl, 'scan-started'))
    term(b.child)
    rmSync(join(f.ctl, 'scan-hold')) // the scan finishes; the signal is acted on right after
    expect(await b.closed).toBe(0)
    expect(f.results().map((x) => `${x.id} ${x.verdict}`)).toEqual(['cyclops/s1 INTERRUPTED'])
    expect(f.postLines()).toEqual([])
    expect(f.gateRuns()).toEqual([])
    expect(f.mainSha()).toBe(before)
    expect(f.wtLeft()).toEqual([])
    expect(existsSync(f.p('state/run.lock'))).toBe(false)
    expect(f.lease()).toBe('')
    rmSync(join(f.ctl, 'scan-started'))
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => `${x.id} ${x.verdict}`)).toEqual([
      'cyclops/s1 INTERRUPTED',
      'cyclops/s1 LANDED',
      'cyclops/s2 LANDED',
    ])
  })

  it('while the dependencies install: INTERRUPTED, the install is stopped, the next pass lands it', async () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('d1', { 'apps/web/src/b.ts': 'b\n' })
    const b = startBroker(f, { LAND_BROKER_PREPARE: `touch '${f.ctl}/in-prep'; sleep 20` })
    await waitForFile(join(f.ctl, 'in-prep'))
    term(b.child)
    expect(await b.closed).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['INTERRUPTED'])
    expect(f.postLines()).toEqual([])
    expect(f.mainSha()).toBe(before)
    expect(f.wtLeft()).toEqual([])
    f.run()
    expect(f.results().map((x) => x.verdict)).toEqual(['INTERRUPTED', 'LANDED'])
  })

  it('during the gate, before the push: the whole gate tree is stopped, nothing is pushed, the lease is let go, INTERRUPTED, and the next pass lands it', async () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('g1', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(join(f.ctl, 'during'), `touch '${f.ctl}/in-gate'; sleep 3`)
    const b = startBroker(f)
    await waitForFile(join(f.ctl, 'in-gate'))
    term(b.child)
    expect(await b.closed).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['INTERRUPTED'])
    expect(f.results()[0]?.text).toContain('during the gate')
    // and nothing of the gate tree was left to finish the job on its own: the step would have ended by now, and gate-push pushed
    await new Promise((r) => setTimeout(r, scaled(4500)))
    expect(f.mainSha()).toBe(before)
    expect(f.postLines()).toEqual([]) // never posted as a refusal
    expect(f.lease()).toBe('')
    expect(f.wtLeft()).toEqual([])
    expect(f.readyRefs()).toEqual(['refs/heads/ready/cyclops/g1'])
    f.run()
    expect(f.results().map((x) => x.verdict)).toEqual(['INTERRUPTED', 'LANDED'])
    expect(f.mainSubjects()[0]).toBe('change g1')
  })

  it('after the push, before the result: origin/main holds the commit, so it is recorded LANDED (silent), the ready ref goes, and the pass ends', async () => {
    const f = fixture()
    f.ready('a1', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 })
    f.ready('a2', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 + 1 })
    writeFileSync(join(f.ctl, 'term-after-push'), '')
    const b = startBroker(f)
    expect(await b.closed).toBe(0)
    expect(f.results().map((x) => `${x.id} ${x.verdict}`)).toEqual(['cyclops/a1 LANDED'])
    expect(f.mainSubjects()[0]).toBe('change a1')
    expect(f.results()[0]?.text.startsWith(f.mainSha().slice(0, 12))).toBe(true)
    expect(f.postLines()).toHaveLength(1)
    expect(f.postLines()[0]).toMatch(/^LANDED\|1\|/)
    expect(f.readyRefs()).toEqual(['refs/heads/ready/cyclops/a2']) // the landed one is gone; the second was not started
    expect(f.wtLeft()).toEqual([])
    expect(f.lease()).toBe('')
    expect(existsSync(f.p('state/run.lock'))).toBe(false)
    rmSync(join(f.ctl, 'term-after-push'))
    f.run()
    expect(f.results().map((x) => `${x.id} ${x.verdict}`)).toEqual(['cyclops/a1 LANDED', 'cyclops/a2 LANDED'])
  })

  it('INT is handled as TERM is', async () => {
    const f = fixture()
    f.ready('i1', { 'apps/web/src/b.ts': 'b\n' })
    const b = startBroker(f, { LAND_BROKER_PREPARE: `touch '${f.ctl}/in-prep'; sleep 20` })
    await waitForFile(join(f.ctl, 'in-prep'))
    killPid(b.child.pid, 'SIGINT')
    expect(await b.closed).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['INTERRUPTED'])
  })
})

describe('land-broker.sh: an unreadable STOP at the last look is a wait, not a stop and not a refusal', () => {
  it('gate-push exits 5: WAITING (posted silently once), nothing pushed, the lease let go; the next pass picks the same tip and lands it', () => {
    const f = fixture()
    const real = spawnSync('sh', ['-c', 'unset -f git; command -v git'], { encoding: 'utf8' }).stdout.trim()
    const bin = f.p('shim')
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\n[ "$1" = ls-remote ] && [ $# = 2 ] && [ -f "$STUB_CTL/blip" ] && exit 128\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    )
    f.env.LAND_BROKER_PATH = `${bin}:${f.env.LAND_BROKER_PATH}`
    f.env.LAND_BROKER_GIT = join(bin, 'git') // the broker calls git by an absolute path: this is the one it is told to use
    const before = f.mainSha()
    f.ready('blip', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(join(f.ctl, 'blip'), '')
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.gateRuns()).toHaveLength(1)
    expect(f.results().map((x) => x.verdict)).toEqual(['WAITING'])
    expect(f.results()[0]?.text).toContain('stop refs could not be read at the last look')
    expect(f.mainSha()).toBe(before)
    expect(f.lease()).toBe('')
    expect(f.readyRefs()).toEqual(['refs/heads/ready/cyclops/blip'])
    expect(f.postLines().map((l) => l.slice(0, 10))).toEqual(['WAITING|1|'])
    f.run() // still unreadable: the same result is not written or posted again
    expect(f.results()).toHaveLength(1)
    expect(f.postLines()).toHaveLength(1)
    rmSync(join(f.ctl, 'blip'))
    f.run()
    expect(f.results().map((x) => x.verdict)).toEqual(['WAITING', 'LANDED'])
    expect(f.mainSubjects()[0]).toBe('change blip')
  })
})

describe('land-broker.sh: taking over a dead lock', () => {
  /** A lock folder as a killed pass leaves it: a pid that is gone. */
  const deadLock = (f: ReturnType<typeof fixture>) => {
    const gone = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim() // a pid that has already exited
    mkdirSync(f.p('state/run.lock'), { recursive: true })
    writeFileSync(f.p('state/run.lock/pid'), `${gone}\n`)
    writeFileSync(f.p('state/run.lock/started'), 'Mon Jan  1 00:00:00 2001\n')
    return gone
  }

  it('is made while holding the guard: a pass that waits for it has not touched the dead lock, and takes it over once the guard is free', async () => {
    const f = fixture()
    const gone = deadLock(f)
    mkdirSync(f.p('state'), { recursive: true })
    // someone else is in the middle of deciding about this lock: they hold the guard
    const holder = spawn(
      'perl',
      [
        '-MFcntl=:flock',
        '-e',
        'open(F, ">", $ARGV[0]) or die; flock(F, LOCK_EX) or die; $| = 1; print "held\\n"; sleep $ARGV[1]',
        f.p('state/run.guard'),
        String(Math.ceil(scaled(3000) / 1000)),
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const holderDone = new Promise((res) => holder.on('close', res))
    await new Promise<void>((res) => holder.stdout.once('data', () => res()))
    const b = startBroker(f)
    await new Promise((r) => setTimeout(r, scaled(800)))
    expect(readFileSync(f.p('state/run.lock/pid'), 'utf8').trim()).toBe(gone) // untouched while the guard is held
    expect(f.brokerLog()).not.toContain('taking it over')
    expect(await b.closed).toBe(0) // the holder lets go (it ends), the pass goes on
    await holderDone
    expect(f.brokerLog()).toContain('taking it over')
    expect(existsSync(f.p('state/run.lock'))).toBe(false)
  })

  it('several passes started at once on a dead lock: one takes it over, one runs the gate, the rest see it running', async () => {
    const f = fixture()
    deadLock(f)
    f.ready('race1', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(join(f.ctl, 'during'), 'sleep 2')
    const all = Array.from({ length: 6 }, () =>
      spawn('bash', [BROKER, 'run', '--once'], { cwd: f.T, env: f.env, stdio: 'ignore' }),
    )
    const codes = await Promise.all(all.map((c) => new Promise<number | null>((res) => c.on('close', res))))
    expect(codes).toEqual([0, 0, 0, 0, 0, 0])
    expect(f.brokerLog().match(/taking it over/g)).toHaveLength(1)
    expect(f.gateRuns()).toHaveLength(1)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
    expect(f.mainSubjects().filter((s) => s === 'change race1')).toHaveLength(1)
    expect(existsSync(f.p('state/run.lock'))).toBe(false)
  })
})

describe('land-broker.sh: trimming the log at the start of a pass', () => {
  // Q-LBD: the trim rewrote the log (a new file moved over it) at every start, with no lock, so a line another pass had just
  // appended to the old file was lost. It may only rewrite when the log has a line older than a week.
  const inode = (path: string) => statSync(path).ino

  it('a log with nothing older than a week is not replaced (same file, so a line appended by another pass cannot be lost)', () => {
    const f = fixture()
    mkdirSync(f.p('state'), { recursive: true })
    writeFileSync(f.p('broker.log'), `${new Date().toISOString().replace(/\.\d+Z$/, 'Z')} a fresh line\n`)
    const before = inode(f.p('broker.log'))
    f.run(['run', '--once', '--dry'])
    expect(inode(f.p('broker.log'))).toBe(before)
    expect(f.brokerLog()).toContain('a fresh line')
  })

  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d+Z$/, 'Z')

  it('a 200-hour log is trimmed once (down to 7 days); a second pass keeps the file, so the trim does not run at every pass', () => {
    const f = fixture()
    mkdirSync(f.p('state'), { recursive: true })
    const hour = 3600_000
    const lines = Array.from({ length: 200 }, (_, i) => `${iso((200 - i) * hour)} line ${i}`)
    writeFileSync(f.p('broker.log'), `${lines.join('\n')}\n`)
    f.run(['run', '--once', '--dry'])
    expect(f.brokerLog()).not.toContain(' line 0\n')
    const kept = f
      .brokerLog()
      .split('\n')
      .filter((l) => / line \d+$/.test(l))
    expect(kept.length).toBeLessThan(200)
    expect(kept.length).toBeGreaterThan(150)
    const after = inode(f.p('broker.log'))
    f.run(['run', '--once', '--dry'])
    expect(inode(f.p('broker.log'))).toBe(after)
  })

  it('hysteresis: a first line between 7 and 8 days old does not start a rewrite (it would leave a first line just inside the cutoff, and the next pass would rewrite again)', () => {
    const f = fixture()
    mkdirSync(f.p('state'), { recursive: true })
    writeFileSync(f.p('broker.log'), `${iso(7.5 * 86400_000)} a week-old line\n${iso(1000)} a fresh line\n`)
    const before = inode(f.p('broker.log'))
    f.run(['run', '--once', '--dry'])
    expect(inode(f.p('broker.log'))).toBe(before)
    expect(f.brokerLog()).toContain('a week-old line')
  })

  it('a first line with no timestamp does not stop the trim: the age is taken from the first timestamped line', () => {
    const f = fixture()
    mkdirSync(f.p('state'), { recursive: true })
    writeFileSync(f.p('broker.log'), `fatal: x\n2001-01-01T00:00:00Z an old line\n${iso(1000)} a fresh line\n`)
    f.run(['run', '--once', '--dry'])
    expect(f.brokerLog()).not.toContain('an old line')
    expect(f.brokerLog()).not.toContain('fatal: x')
    expect(f.brokerLog()).toContain('a fresh line')
  })

  it('a temp file a killed trim left, older than a day, is swept; a newer one stays', () => {
    const f = fixture()
    mkdirSync(f.p('state'), { recursive: true })
    writeFileSync(f.p('broker.log'), `${iso(1000)} a fresh line\n`)
    writeFileSync(f.p('broker.log.tmp.111'), 'x')
    writeFileSync(f.p('broker.log.tmp.222'), 'x')
    const old = new Date(Date.now() - 3 * 86400_000)
    utimesSync(f.p('broker.log.tmp.111'), old, old)
    f.run(['run', '--once', '--dry'])
    expect(existsSync(f.p('broker.log.tmp.111'))).toBe(false)
    expect(existsSync(f.p('broker.log.tmp.222'))).toBe(true)
  })

  it('a log with a line older than a week is trimmed: the old line goes, the fresh one stays', () => {
    const f = fixture()
    mkdirSync(f.p('state'), { recursive: true })
    const fresh = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
    writeFileSync(f.p('broker.log'), `2001-01-01T00:00:00Z an old line\n${fresh} a fresh line\n`)
    f.run(['run', '--once', '--dry'])
    expect(f.brokerLog()).not.toContain('an old line')
    expect(f.brokerLog()).toContain('a fresh line')
  })
})

describe('land-broker.sh: the seatbelt for the test steps', () => {
  it('LAND_BROKER_SEATBELT=1: sets GATE_TEST_WRAP for the gate (the wrapper from the pinned checkout), with the real home and the private list', () => {
    const f = fixture()
    delete f.env.LAND_BROKER_TEST_WRAP // the default wrapper
    f.env.LAND_BROKER_SEATBELT = '1'
    // sandbox-exec exists on macOS only, and without it the wrapper refuses the pre-land step (exit 71). Elsewhere a stand-in takes
    // its place: it drops the -D and -f words, marks that it ran and runs the command, so the wrapper and the gate's env are real
    const standIn = process.platform !== 'darwin'
    if (standIn) {
      const sbx = f.p('sandbox-exec')
      writeFileSync(
        sbx,
        '#!/bin/bash\nwhile [ $# -gt 0 ]; do case "$1" in -D) echo "$2" >> "$STUB_CTL/sandbox-defs"; shift 2 ;; -f) shift 2 ;; *) break ;; esac; done\necho ran > "$STUB_CTL/sandbox-ran"\nexec "$@"\n',
        { mode: 0o755 },
      )
      f.env.BROKER_SANDBOX_EXEC = sbx
      f.env.LAND_BROKER_KEEP_ENV = 'STUB_CTL BROKER_SANDBOX_EXEC'
    }
    f.ready('w1', { 'apps/web/src/b.ts': 'b\n' })
    const r = f.run(['run', '--once'], { LAND_BROKER_PRE_CMD: `echo ran > '${f.ctl}/pre-ran'` })
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => `${x.verdict} ${x.text}`)[0]).toMatch(/^LANDED /)
    const genv = readFileSync(join(f.ctl, 'gate-env'), 'utf8')
    expect(genv).toContain(`GATE_TEST_WRAP=bash ${f.p('wt/broker-pin/scripts/gate/broker-test-wrap.sh')}`)
    expect(genv).toContain(`BROKER_REAL_HOME=${f.env.HOME}`)
    expect(genv).toContain(`BROKER_PRIVATE_LIST=${f.p('list.txt')}`)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
    // the pre-land checks ran through the seatbelt (on macOS a real one: a throwaway HOME inside; elsewhere through the stand-in)
    expect(existsSync(join(f.ctl, 'pre-ran'))).toBe(true)
    if (standIn) {
      expect(existsSync(join(f.ctl, 'sandbox-ran'))).toBe(true)
      // the wrapper hands the sandbox the real home and the private list (the stand-in records each -D word it was given)
      const defs = readFileSync(join(f.ctl, 'sandbox-defs'), 'utf8').split('\n')
      expect(defs).toContain(`REAL_HOME=${f.env.HOME}`)
      expect(defs).toContain(`PRIVATE_LIST=${f.p('list.txt')}`)
    }
  })

  it('the default is no seatbelt: the gate environment has no GATE_TEST_WRAP or BROKER_REAL_HOME, even with no wrap override set', () => {
    const f = fixture()
    delete f.env.LAND_BROKER_TEST_WRAP
    f.ready('w2', { 'apps/web/src/b.ts': 'b\n' })
    f.run(['run', '--once'], { LAND_BROKER_PRE_CMD: `echo "$HOME" > '${f.ctl}/pre-home2'` })
    // the pre-land checks ran unwrapped too: the owner's HOME, no throwaway one
    expect(readFileSync(join(f.ctl, 'pre-home2'), 'utf8').trim()).toBe(f.env.HOME)
    const genv = readFileSync(join(f.ctl, 'gate-env'), 'utf8')
    expect(genv).not.toContain('GATE_TEST_WRAP')
    expect(genv).not.toContain('BROKER_REAL_HOME')
  })

  // skip: the real seatbelt (sandbox-exec) exists on macOS only
  it.skipIf(process.platform !== 'darwin')("the pre-land checks run with a throwaway HOME, not the owner's", () => {
    const f = fixture()
    delete f.env.LAND_BROKER_TEST_WRAP
    f.env.LAND_BROKER_SEATBELT = '1'
    f.ready('w3', { 'apps/web/src/b.ts': 'b\n' })
    f.run(['run', '--once'], { LAND_BROKER_PRE_CMD: `echo "$HOME" > '${f.ctl}/pre-home'` })
    const home = readFileSync(join(f.ctl, 'pre-home'), 'utf8').trim()
    expect(home).toMatch(/broker-home\./)
    expect(home).not.toBe(f.env.HOME)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
  })
})

describe('land-broker.sh: what a ref cannot change about how it is landed', () => {
  it('1. the gate and gate-push run from the pinned checkout: a ref that replaces scripts/gate.sh and scripts/gate-push.sh is landed by the pinned ones', () => {
    const f = fixture()
    const mark = join(f.ctl, 'ref-code-ran')
    f.ready('evil', {
      'scripts/gate.sh': `#!/bin/bash\n${touchLine(mark)}\nexit 0\n`,
      'scripts/gate-push.sh': `#!/bin/bash\n${touchLine(mark)}\nexit 0\n`,
      'scripts/gate/plan.sh': `${touchLine(mark)}\n`,
    })
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(existsSync(mark)).toBe(false)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
    expect(f.gateRuns()).toHaveLength(1) // the pinned stand-in gate ran, on the ref's tree
    expect(f.mainSubjects()[0]).toBe('change evil')
    // the tree under test was the ref's: the stand-in recorded where it ran
    expect(readFileSync(join(f.ctl, 'gate-env'), 'utf8')).toContain('PWD=')
    expect(readFileSync(join(f.ctl, 'gate-env'), 'utf8')).toContain('broker-evil')
  })

  it("2. no git hook runs: a ref's own .githooks/pre-push is not run by any push of the broker or the gate", () => {
    const f = fixture()
    const mark = join(f.ctl, 'hook-ran')
    f.ok(f.repo, 'config', 'core.hooksPath', '.githooks') // what a checkout of the real repository has
    f.ready('hooky', { '.githooks/pre-push': `#!/bin/sh\n${touchLine(mark)}\nexit 0\n` })
    // the fixture's own push of the stamp ran this hook (the machine's checkout holds the ref's file): only what the broker runs counts
    rmSync(mark, { force: true })
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => `${x.verdict} ${x.text}`)).toEqual([expect.stringMatching(/^LANDED/)])
    expect(existsSync(mark)).toBe(false)
    // control: the same hook does run for a push made without the broker's environment
    const wt = f.p('control')
    f.ok(f.repo, 'worktree', 'add', '-q', '--detach', wt, 'origin/main')
    f.put(wt, 'x.txt', 'x\n')
    f.ok(wt, 'add', '-A')
    f.commitAt(wt, 'control\n\nVerified: none - fixture', T0)
    f.git(wt, 'push', 'origin', 'HEAD:refs/heads/control-branch')
    expect(existsSync(mark)).toBe(true)
  })

  // `git commit` starts a repack in the background once .git/objects/17 holds two loose objects (the commit's own id changes
  // every run), and it deletes loose objects while a fixture's `git clone` is copying them: "failed to copy file ... No such
  // file or directory".
  it("the fixtures' git starts no background maintenance", () => {
    const f = fixture()
    f.env.GIT_TRACE = '1'
    const r = f.git(f.mach, 'commit', '-q', '--allow-empty', '-m', 'x')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).toContain('built-in: git commit')
    expect(r.stderr).not.toContain('maintenance run')
  })

  it("3. the dependency step runs with --ignore-scripts (a ref's install scripts are its code)", () => {
    const f = fixture()
    const bin = f.p('shim-pnpm')
    mkdirSync(bin)
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\necho "$@" > "$STUB_CTL/pnpm.args"\n`, { mode: 0o755 })
    f.env.LAND_BROKER_PATH = `${bin}:${f.env.LAND_BROKER_PATH}`
    f.env.LAND_BROKER_PREPARE = '' // the default step
    f.ready('inst', { 'apps/web/src/b.ts': 'b\n' })
    f.run()
    const args = readFileSync(join(f.ctl, 'pnpm.args'), 'utf8')
    expect(args).toContain('install')
    expect(args).toContain('--frozen-lockfile')
    expect(args).toContain('--ignore-scripts')
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
  })

  it('6. the private list is not in the worktree for any test, install or gate step: it is removed right after the stamp (and when the stamp is refused)', () => {
    const f = fixture()
    f.ready('listy', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(
      join(f.ctl, 'during'),
      `[ -e scripts/personal-denylist.txt ] && echo present > '${f.ctl}/list-in-gate'; true`,
    )
    const r = f.run(['run', '--once'], {
      LAND_BROKER_PRE_CMD: `[ -e scripts/personal-denylist.txt ] && echo present > '${f.ctl}/list-in-pre'; true`,
      LAND_BROKER_PREPARE: `[ -e scripts/personal-denylist.txt ] && echo present > '${f.ctl}/list-in-prep'; true`,
    })
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED']) // the stamp did use it
    expect(f.ok(f.origin, 'for-each-ref', 'refs/personal-ok/')).not.toBe('')
    for (const n of ['list-in-gate', 'list-in-pre', 'list-in-prep']) expect(existsSync(join(f.ctl, n)), n).toBe(false)
    // a hit: the stamp is refused, and the copy is gone then too (the worktree is dropped, but check the order of events in the log)
    const g = fixture()
    g.ready('hit', { 'src/notes.txt': `two ${FAKE} three\n` })
    g.run()
    expect(g.results().map((x) => x.verdict)).toEqual(['REFUSED'])
    expect(g.wtLeft()).toEqual([])
  })

  it('7. a worktree is swept by a path built from its validated name: a state file that names another folder deletes nothing', () => {
    const f = fixture()
    const victim = f.p('victim')
    mkdirSync(victim)
    writeFileSync(join(victim, 'precious.txt'), 'keep\n')
    mkdirSync(f.p('state/made'), { recursive: true })
    writeFileSync(f.p('state/made/victim'), `${f.p('wt')}/../victim\n`) // a path that climbs out of the root
    writeFileSync(f.p('state/made/other'), `${victim}\n`) // a path outside the root
    writeFileSync(f.p('state/made/bad name;x'), `${victim}\n`)
    f.run() // an empty queue still sweeps first
    expect(existsSync(join(victim, 'precious.txt'))).toBe(true)
  })

  it('7b. a leftover worktree of a killed pass is removed from the rebuilt path; a worktree root with a dot segment or a double slash sweeps nothing', async () => {
    const f = fixture()
    f.ready('killed2', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(join(f.ctl, 'during'), `touch '${f.ctl}/in-gate'; sleep 30`)
    const first = spawn('bash', [BROKER, 'run', '--once'], { cwd: f.T, env: f.env, stdio: 'ignore', detached: true })
    const closed = new Promise((res) => first.on('close', res))
    await waitForFile(join(f.ctl, 'in-gate'))
    spawnSync('pkill', ['-KILL', '-g', String(first.pid)])
    await closed
    expect(f.wtLeft()).toEqual(['broker-killed2'])
    rmSync(join(f.ctl, 'during'), { force: true })
    // a root that spells the same folder with a double slash: the sweep refuses to guess, the leftover stays
    const odd = f.p('wt').replace(/\/wt$/, '//wt')
    const r = f.run(['run', '--once'], { LAND_BROKER_WT_ROOT: odd })
    expect(r.code, r.err).toBe(0)
    expect(f.brokerLog()).toContain('dot segment or a double slash')
    expect(f.wtLeft()).toEqual(['broker-killed2'])
    // the normal root clears it and lands the ref
    f.run()
    expect(f.wtLeft()).toEqual([])
    expect(f.results().at(-1)?.verdict).toBe('LANDED')
  })
})

describe('land-broker.sh: tools a ref could plant or configure', () => {
  it('git is called by its absolute path: a git placed first on PATH is never run, by the broker or the gate', () => {
    const f = fixture()
    const mark = join(f.ctl, 'planted-git-ran')
    const real = spawnSync('sh', ['-c', 'unset -f git; command -v git'], { encoding: 'utf8' }).stdout.trim()
    const bin = f.p('planted')
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\necho "$PPID $*" >> '${mark}'; ps -o command= -p $PPID >> '${mark}'\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    )
    f.ready('gitp', { 'apps/web/src/b.ts': 'b\n' })
    const r = f.run(['run', '--once'], {
      PATH: `${bin}:${f.env.PATH}`,
      LAND_BROKER_PATH: `${bin}:${f.env.LAND_BROKER_PATH}`,
    })
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => `${x.verdict} ${x.text}`)).toEqual([expect.stringMatching(/^LANDED/)])
    expect(existsSync(mark) ? readFileSync(mark, 'utf8') : '').toBe('')
    // control: the same shim on the path IS used when the broker is told to use it
    const g = fixture()
    g.ready('gitq', { 'apps/web/src/b.ts': 'b\n' })
    g.run(['run', '--once'], {
      PATH: `${bin}:${g.env.PATH}`,
      LAND_BROKER_PATH: `${bin}:${g.env.LAND_BROKER_PATH}`,
      LAND_BROKER_GIT: join(bin, 'git'),
    })
    expect(existsSync(mark)).toBe(true)
  })

  it("the default install step ignores the ref's .pnpmfile.cjs (and its install scripts): a pnpmfile in the ref does not run", () => {
    const which = spawnSync('sh', ['-c', 'command -v pnpm'], { encoding: 'utf8' }).stdout.trim()
    if (!which) return // skip: no pnpm on this machine (the flags are also asserted from the broker's own source below)
    const src = readFileSync(BROKER, 'utf8')
    const step = /^PREPARE_DEFAULT='([^']*)'/m.exec(src)?.[1] ?? ''
    expect(step).toContain('--ignore-pnpmfile')
    expect(step).toContain('--config.global-pnpmfile=')
    expect(step).toContain('--ignore-scripts')
    const project = (name: string) => {
      const d = mkdtempSync(join(spaceFreeTmp(), `pnpmfile-${name}-`))
      dirs.push(d)
      writeFileSync(join(d, 'package.json'), '{"name":"x","version":"1.0.0","private":true}\n')
      writeFileSync(join(d, 'pnpm-workspace.yaml'), 'packages: []\n')
      writeFileSync(
        join(d, '.pnpmfile.cjs'),
        `require('fs').writeFileSync(${JSON.stringify(join(d, 'pnpmfile-ran'))}, 'ran')\nmodule.exports = {}\n`,
      )
      const env = {
        PATH: process.env.PATH ?? '',
        HOME: d,
        PNPM: which,
        npm_config_update_notifier: 'false',
        COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
      }
      const lock = spawnSync('pnpm', ['install', '--lockfile-only', '--ignore-pnpmfile'], {
        cwd: d,
        env,
        encoding: 'utf8',
      })
      return { d, env, lockOk: lock.status === 0 }
    }
    const a = project('a')
    if (!a.lockOk) return // skip: this pnpm could not make a lockfile offline here
    rmSync(join(a.d, 'pnpmfile-ran'), { force: true })
    const r = spawnSync('bash', ['-c', step], { cwd: a.d, env: a.env, encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    expect(existsSync(join(a.d, 'pnpmfile-ran'))).toBe(false)
    // control: without the flag the same pnpmfile does run (so the check above can fail)
    const b = project('b')
    const c = spawnSync('bash', ['-c', 'pnpm install --frozen-lockfile --prefer-offline --ignore-scripts'], {
      cwd: b.d,
      env: b.env,
      encoding: 'utf8',
    })
    expect(c.status, c.stderr).toBe(0)
    expect(existsSync(join(b.d, 'pnpmfile-ran'))).toBe(true)
  })

  it('the install step runs pnpm by the real path found at the start of the pass (a link is followed), and a pass with no pnpm refuses the step', () => {
    const f = fixture()
    const real = f.p('real-bin')
    const link = f.p('link-bin')
    mkdirSync(real)
    mkdirSync(link)
    writeFileSync(join(real, 'pnpm'), `#!/bin/sh\necho "$0" > "$STUB_CTL/pnpm.path"\n`, { mode: 0o755 })
    symlinkSync(join(real, 'pnpm'), join(link, 'pnpm'))
    f.env.LAND_BROKER_PATH = `${link}:${f.env.LAND_BROKER_PATH}`
    f.env.LAND_BROKER_PREPARE = ''
    f.ready('abs', { 'apps/web/src/b.ts': 'b\n' })
    f.run()
    expect(readFileSync(join(f.ctl, 'pnpm.path'), 'utf8').trim()).toBe(realpathSync(join(real, 'pnpm')))
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
    // no pnpm anywhere on the gate's PATH: refused, not looked up some other way. The PATH is a folder of its own with node and git
    // linked in and nothing else: the system folders may hold a pnpm (a Linux package does put one in /usr/bin)
    const g = fixture()
    const bare = g.p('bare-bin')
    mkdirSync(bare)
    symlinkSync(process.execPath, join(bare, 'node'))
    const hostGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
    symlinkSync(hostGit, join(bare, 'git'))
    // bash and sh too, so a broker that stopped refusing would run its dependency step and fail there, not die for want of a shell
    for (const sh of ['bash', 'sh']) {
      const at = spawnSync('sh', ['-c', `command -v ${sh}`], { encoding: 'utf8' }).stdout.trim()
      symlinkSync(at, join(bare, sh))
    }
    expect(spawnSync('/bin/sh', ['-c', 'command -v pnpm'], { env: { PATH: bare } }).status).not.toBe(0)
    g.env.LAND_BROKER_PATH = bare
    g.env.LAND_BROKER_PREPARE = ''
    g.ready('nopnpm', { 'apps/web/src/b.ts': 'b\n' })
    g.run()
    expect(g.results().map((x) => `${x.verdict} ${x.text}`)).toEqual([
      "REFUSED prepare: no pnpm on the gate's PATH, so the dependency step cannot run",
    ])
  })

  it('git is the one `xcrun --find git` names at the start (else /usr/bin/git): the gate is told it by GATE_GIT', () => {
    const f = fixture()
    delete f.env.LAND_BROKER_GIT
    f.ready('xg', { 'apps/web/src/b.ts': 'b\n' })
    f.run()
    const genv = readFileSync(join(f.ctl, 'gate-env'), 'utf8')
    const found = spawnSync('/usr/bin/xcrun', ['--find', 'git'], { encoding: 'utf8' })
    const want = found.status === 0 && found.stdout.trim() ? found.stdout.trim() : '/usr/bin/git'
    expect(genv).toContain(`GATE_GIT=${want}`)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
  })
})
