// Part of what was land-broker.test.ts (helpers: land-broker-helpers.ts).
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { BROKER, DAY, execSyncIn, fixture, here, MAC_HOME, T0 } from './land-broker-helpers'
import { FAKE } from './personal-watch-fixture'

describe('land-broker.sh', () => {
  it('1. an empty queue does nothing and leaves no worktree', () => {
    const f = fixture()
    const before = f.mainSha()
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results()).toEqual([])
    expect(f.wtLeft()).toEqual([])
    expect(f.mainSha()).toBe(before)
    expect(f.gateRuns()).toEqual([])
    expect(readFileSync(f.p('state/last-pass'), 'utf8')).toContain('empty queue')
    expect(f.ok(f.origin, 'for-each-ref', 'refs/fleet/', 'refs/personal-ok/')).toBe('') // not even a result line
  })

  it('2. two ready refs land oldest first, the second rebased on the first; the ready refs go, LANDED posts are silent', () => {
    const f = fixture()
    f.ready('newer', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 + DAY })
    f.ready('older', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 })
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.mainSubjects().slice(0, 3)).toEqual(['change newer', 'change older', 'base'])
    expect(f.results().map((x) => `${x.id} ${x.verdict}`)).toEqual(['cyclops/older LANDED', 'cyclops/newer LANDED'])
    expect(f.readyRefs()).toEqual([]) // deleted after LANDED
    const top = f.mainSha()
    expect(f.results()[1]?.text.startsWith(top.slice(0, 12))).toBe(true) // the sha that is on main, not the ref's old one
    expect(f.fleetLine()).toBe(`broker: cyclops/newer LANDED ${top.slice(0, 12)}`)
    const posts = f.postLines()
    expect(posts).toHaveLength(2)
    for (const l of posts) expect(l.startsWith('LANDED|1|')).toBe(true) // silent one-liners
    expect(f.wtLeft()).toEqual([]) // its own worktrees are gone
    expect(f.ok(f.repo, 'branch', '--list', 'landbroker/*')).toBe('')
    expect(f.lease()).toBe('')
    // the gate ran for each, in the clean environment: nothing of the caller's, the machine name set
    const env = readFileSync(join(f.ctl, 'gate-env'), 'utf8')
    expect(env).toContain('TALOS_MACHINE=delphi')
  })

  it('3. every ready ref needs an approval file naming its tip: none waits (posted silently once), another tip or an unsafe file or folder waits, the right one lands', () => {
    const f = fixture()
    const before = f.mainSha()
    const tip = f.ready('gi', { 'scripts/new-helper.sh': 'echo hi\n' }, { approve: false })
    let r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['WAITING'])
    expect(f.results()[0]?.text).toContain('waiting for approval: file cyclops__gi')
    expect(f.gateRuns()).toEqual([])
    expect(f.wtLeft()).toEqual([]) // the ref's own worktree is gone (the pinned checkout stays)
    expect(f.mainSha()).toBe(before)
    expect(f.postLines()).toHaveLength(1) // posted once, silently
    expect(f.postLines()[0]).toMatch(/^WAITING\|1\|cyclops\/gi: WAITING waiting for approval/)
    f.run()
    expect(f.postLines()).toHaveLength(1) // not again for the same tip
    expect(f.results()).toHaveLength(1)
    // an approval of another commit (the base the ref grew from) is not an approval of this tip
    f.approve('cyclops', 'gi', before)
    f.run()
    expect(f.results().at(-1)?.text).toContain('is for another tip')
    expect(f.gateRuns()).toEqual([])
    // the right tip, but written so that anyone could have: a file others can write, a link, a folder others can write
    const file = f.approve('cyclops', 'gi', tip)
    chmodSync(file, 0o666)
    f.run()
    expect(f.results().at(-1)?.text).toContain('is not safe to read')
    rmSync(file)
    writeFileSync(f.p('elsewhere'), `${tip} ${before}\n`, { mode: 0o600 })
    symlinkSync(f.p('elsewhere'), file)
    f.run()
    expect(f.results().at(-1)?.text).toContain('is not safe to read')
    rmSync(file)
    f.approve('cyclops', 'gi', tip)
    chmodSync(f.p('approve'), 0o777)
    f.run()
    expect(f.results().at(-1)?.text).toContain('approval folder is not safe')
    chmodSync(f.p('approve'), 0o700)
    expect(f.gateRuns()).toEqual([])
    expect(f.mainSha()).toBe(before)
    // the right file in the right folder
    r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().at(-1)?.verdict).toBe('LANDED')
    expect(f.mainSubjects()[0]).toBe('change gi')
    const gate = f.gateRuns()
    expect(gate).toHaveLength(1)
    expect(gate[0]).not.toContain('--fast') // a gate input: the full gate
    // the broker does not touch the approval
    expect(existsSync(f.p('approve/cyclops__gi'))).toBe(true)
  })

  it("3e. a ready ref needs a checks-only stamp for its tip: none, another tip's or an old gate's is refused with one line; the right one, pushed later, lands the same tip", () => {
    const f = fixture()
    const before = f.mainSha()
    const tip = f.ready('stamped', { 'apps/web/src/b.ts': 'b\n' }, { stamp: 'none' })
    const line = `no checks-only stamp for ${tip.slice(0, 7)}: run scripts/gate.sh --checks-only and push again`
    f.run()
    expect(f.results().map((x) => [x.verdict, x.text])).toEqual([['REFUSED', line]])
    expect(f.gateRuns()).toEqual([])
    expect(f.mainSha()).toBe(before)
    expect(f.wtLeft()).toEqual([])
    expect(f.postLines()).toHaveLength(1)
    // looked at again every pass, and the same line is not written or posted twice
    f.run()
    expect(f.results()).toHaveLength(1)
    expect(f.postLines()).toHaveLength(1)
    // a stamp of the parent commit, pushed under this tip's name
    f.stamp(tip, 'other-tip')
    f.run()
    expect(f.results()).toHaveLength(1)
    expect(f.brokerLog()).toContain('the ref is not a stamp tag of this tip')
    // a stamp of an old gate (not the version main has)
    f.stamp(tip, 'old-gate')
    f.run()
    expect(f.results()).toHaveLength(1)
    expect(f.brokerLog()).toContain('the stamp is from another gate version')
    expect(f.gateRuns()).toEqual([])
    expect(f.mainSha()).toBe(before)
    // the right stamp: the same tip lands, and the stamp ref is left alone
    f.stamp(tip, 'good')
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().at(-1)?.verdict).toBe('LANDED')
    expect(f.mainSubjects()[0]).toBe('change stamped')
    expect(f.gateRuns()).toHaveLength(1)
    expect(f.ok(f.repo, 'for-each-ref', 'refs/broker/checks-ok/')).toBe('') // the broker's own copy is gone
  })

  it('3e2. a stamp that cannot be looked up is WAITING, not a refusal; a missing one is the refusal', () => {
    const f = fixture()
    const tip = f.ready('flaky', { 'apps/web/src/b.ts': 'b\n' })
    const wrap = f.p('git-wrap.sh')
    writeFileSync(
      wrap,
      '#!/bin/sh\ncase "$*" in *ls-remote*refs/checks-ok/*) echo "fatal: unable to access" >&2; exit 128 ;; esac\nexec git "$@"\n',
      { mode: 0o755 },
    )
    f.run(['run', '--once'], { LAND_BROKER_GIT: wrap })
    expect(f.results().map((x) => x.verdict)).toEqual(['WAITING'])
    expect(f.results()[0]?.text).toContain('could not be read from origin')
    expect(f.ok(f.origin, 'for-each-ref', 'refs/fleet/land/')).toBe('') // no durable result for a lookup that failed
    expect(f.gateRuns()).toEqual([])
    f.run() // origin answers again: the same tip lands
    expect(f.results().at(-1)?.verdict).toBe('LANDED')
    expect(f.readyRefs()).toEqual([])
    expect(tip).toBeTruthy()
  })

  it("3e3. a branch cut before main's last gate edit is not refused for it (the stamp of the gate its author ran counts); one that edits the gate must rebase first", () => {
    const f = fixture()
    const mainEdits = (file: string, how: string) =>
      execSyncIn(
        f.other,
        `cd '${f.other}' && git pull -q && ${how} && git add -A && git commit -qm 'main edits ${file}' && git push -q origin HEAD:main`,
      )
    // plain change, cut before main edits gate-inputs.txt: lands
    const plain = f.ready('forked', { 'apps/web/src/b.ts': 'b\n' })
    mainEdits('gate-inputs.txt', "echo '# main edit' >> scripts/gate-inputs.txt")
    f.approve('cyclops', 'forked', plain, f.mainSha())
    f.run()
    expect(f.results().at(-1)?.verdict, f.brokerLog()).toBe('LANDED')
    // a change that edits gate-inputs.txt, cut before main edited gate.sh: its stamp carries the old gate.sh, so it does not count
    const gi = readFileSync(join(here, 'gate-inputs.txt'), 'utf8')
    const dodge = f.ready('dodge', { 'scripts/gate-inputs.txt': `${gi}^scripts/new-gate-file$\n` }, { when: T0 + 1 })
    mainEdits('gate.sh', "echo '# newer gate' >> scripts/gate.sh")
    f.approve('cyclops', 'dodge', dodge, f.mainSha())
    f.run()
    expect(f.results().at(-1)?.verdict).toBe('REFUSED')
    expect(f.results().at(-1)?.text).toBe(
      "the stamp is from an older gate than main's: rebase onto main, run scripts/gate.sh --checks-only, push again",
    )
    expect(f.gateRuns()).toHaveLength(1) // only the landed one's
  })

  it('3f. a stamp is not a pass: the gate still runs and still refuses a stamped ref', () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('red', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(join(f.ctl, 'fail'), 'REFUSED: a test failed\n')
    f.run()
    expect(f.results().at(-1)?.verdict).toBe('REFUSED')
    expect(f.results().at(-1)?.text).toContain('gate:')
    expect(f.gateRuns()).toHaveLength(1)
    expect(f.mainSha()).toBe(before)
  })

  it("3g. a change that edits the gate is stamped by its own gate; main's old version does not count for it, and main's does for any other change", () => {
    const f = fixture()
    const gi = readFileSync(join(here, 'gate-inputs.txt'), 'utf8')
    const edit = { 'scripts/gate-inputs.txt': `${gi}^scripts/new-gate-file$\n` }
    f.ready('edits-gate', edit, { stamp: 'main-gate' })
    f.run()
    expect(f.results().at(-1)?.verdict).toBe('REFUSED')
    expect(f.results().at(-1)?.text).toContain('no checks-only stamp for')
    expect(f.brokerLog()).toContain('the stamp is from another gate version')
    expect(f.gateRuns()).toEqual([])
    f.ready('edits-gate-2', edit, { when: T0 + 1 }) // stamped with the version of its own tree
    f.run()
    expect(f.results().at(-1)?.verdict).toBe('LANDED')
    f.ready('plain-stamp', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 + 2, stamp: 'main-gate' })
    f.run()
    expect(f.results().at(-1)?.verdict).toBe('LANDED') // an unchanged gate: main's version is the right one
  })

  it('3h. the cheap checks the broker runs before its gate are the ones gate.sh --checks-only runs (the same three test files)', () => {
    const broker = readFileSync(BROKER, 'utf8')
    const gate = readFileSync(join(here, 'gate.sh'), 'utf8')
    const pre = /PRE_DEFAULT='node_modules\/\.bin\/vitest run --project scripts ((?:scripts\/\S+\.test\.ts ?)+)/.exec(
      broker,
    )?.[1]
    const loop = /for f in ([a-z -]+); do\s+\[ -f "scripts\/\$f\.test\.ts" \] \|\| refuse/.exec(gate)?.[1]
    expect(pre, 'the broker line').toBeTruthy()
    expect(loop, 'the gate loop').toBeTruthy()
    expect((loop ?? '').split(' ').map((n) => `scripts/${n}.test.ts`)).toEqual((pre ?? '').trim().split(' '))
  })

  it('3b. a file is for one tip: a new tip on the same ref waits again; a line with more than the two shas does not count', () => {
    const f = fixture()
    f.ready('gi2', { 'scripts/one.sh': '1\n' })
    const tip2 = f.ready('gi2', { 'scripts/two.sh': '2\n' }, { when: T0 + 5, approve: false }) // pushed after the approval: another tip
    const old = f.ok(f.origin, 'rev-parse', 'refs/heads/ready/cyclops/gi2^')
    f.approve('cyclops', 'gi2', old)
    const before = f.mainSha()
    f.run()
    expect(f.results().map((x) => x.verdict)).toEqual(['WAITING'])
    expect(f.mainSha()).toBe(before)
    for (const bad of [
      `${tip2} ${before} and more\n`,
      `${tip2} ${before}\nsecond line\n`,
      `${tip2}\n`,
      `${tip2.toUpperCase()} ${before}\n`,
    ]) {
      f.approve('cyclops', 'gi2', tip2, before, bad)
      f.run()
      expect(f.mainSha()).toBe(before)
    }
    f.approve('cyclops', 'gi2', tip2, before)
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().at(-1)?.verdict).toBe('LANDED')
  })

  it("3c. a plain change needs an approval too (not only a gate-input one), and a file for one machine is not another machine's", () => {
    const f = fixture()
    const before = f.mainSha()
    const tip = f.ready('plain', { 'apps/web/src/b.ts': 'b\n' }, { approve: false })
    f.approve('lemnos', 'plain', tip) // the same name on another machine
    f.run()
    expect(f.results().map((x) => x.verdict)).toEqual(['WAITING'])
    expect(f.mainSha()).toBe(before)
    f.approve('cyclops', 'plain', tip)
    f.run()
    expect(f.results().at(-1)?.verdict).toBe('LANDED')
  })

  it('3d. main moving after the read: a change that touches a gate input voids the approval ("main changed a gate input since the read"); one that does not, does not', () => {
    const f = fixture()
    const tip = f.ready('late', { 'apps/web/src/b.ts': 'b\n' }) // approved against main as it is now
    execSyncIn(f.other, f.otherPushesToMain('scripts/new-gate-input.sh'))
    const moved = f.mainSha()
    f.run()
    expect(f.results().map((x) => x.verdict)).toEqual(['WAITING'])
    expect(f.results()[0]?.text).toContain('main changed a gate input since the read')
    expect(f.gateRuns()).toEqual([])
    expect(f.mainSha()).toBe(moved)
    // read again against the new main: lands
    f.approve('cyclops', 'late', tip, moved)
    f.run()
    expect(f.results().at(-1)?.verdict).toBe('LANDED')
    // and a main that only moved in a plain file is no reason to wait
    const tip2 = f.ready('late2', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 + 2 })
    execSyncIn(f.other, f.otherPushesToMain('docs/other.md'))
    f.run()
    expect(f.results().at(-1)).toMatchObject({ id: 'cyclops/late2', verdict: 'LANDED', tip: tip2 })
  })

  it('4. a missing private list is REFUSED, not skipped (an empty one too); no stamp, no gate', () => {
    for (const list of [{ LAND_BROKER_LIST: '/nonexistent/personal-denylist.txt' }, { LAND_BROKER_LIST: '' }]) {
      const f = fixture(list)
      if (list.LAND_BROKER_LIST === '') {
        // an empty file named, not "unset": the scan has no rule in it
        writeFileSync(f.p('empty-list.txt'), '# nothing\n')
        f.env.LAND_BROKER_LIST = f.p('empty-list.txt')
      }
      const before = f.mainSha()
      f.ready('nolist', { 'apps/web/src/b.ts': 'b\n' })
      const r = f.run(['run', '--once'], { LAND_BROKER_LIST: f.env.LAND_BROKER_LIST ?? '' })
      expect(r.code, r.err).toBe(0)
      expect(f.results().map((x) => x.verdict)).toEqual(['REFUSED'])
      expect(f.results()[0]?.text).toContain('the scan cannot run')
      expect(f.gateRuns()).toEqual([])
      expect(f.mainSha()).toBe(before)
      expect(f.ok(f.origin, 'for-each-ref', 'refs/personal-ok/')).toBe('')
      expect(f.readyRefs()).toEqual(['refs/heads/ready/cyclops/nolist']) // kept
      expect(f.postLines()[0]).toMatch(/^REFUSED\|0\|/) // REFUSED notifies
    }
  })

  it('5. a scan hit is REFUSED; the post, the ref line and the result hold no matched text, the log holds file:line only', () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('leak', { 'src/notes.txt': `one\ntwo ${FAKE} three\n` })
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['REFUSED'])
    expect(f.gateRuns()).toEqual([])
    expect(f.mainSha()).toBe(before)
    const shown = f.lines(f.p('state/results.tsv'), f.p('posts.log')) + f.fleetLine() + r.out + r.err
    expect(shown.toLowerCase()).not.toContain('quillmoor')
    expect(f.brokerLog().toLowerCase()).not.toContain('quillmoor')
    expect(f.brokerLog()).toContain('src/notes.txt:2')
    expect(f.brokerLog()).not.toMatch(/rule line/) // not the rule's name either
    expect(f.fleetLine()).toContain('REFUSED personal scan')
  })

  it('6a. STOP set before the gate: nothing runs, no worktree, main unchanged; stop/<name> stops that ref only; clearing it lands it', () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('held', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 })
    f.ready('free', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 + 1 })
    f.stop('held', 'freeze this one')
    let r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => `${x.id} ${x.verdict}`)).toEqual(['cyclops/held STOPPED', 'cyclops/free LANDED'])
    expect(f.results()[0]?.text).toBe('stopped by refs/fleet/stop/held (freeze this one)')
    expect(f.mainSubjects().slice(0, 2)).toEqual(['change free', 'base'])
    expect(f.postLines().find((l) => l.startsWith('STOPPED|0|'))).toContain('freeze this one') // STOPPED notifies
    // the stop is still there next pass: no second result, no second post
    const n = f.postLines().length
    f.run()
    expect(f.results()).toHaveLength(2)
    expect(f.postLines()).toHaveLength(n)
    // all: nothing at all runs, for any ref
    f.stop('all', 'release freeze')
    f.clearStop('held')
    const afterFree = f.mainSha()
    rmSync(join(f.ctl, 'gate.log'))
    r = f.run()
    expect(f.gateRuns()).toEqual([])
    expect(f.wtLeft()).toEqual([])
    expect(f.mainSha()).toBe(afterFree)
    expect(f.results().at(-1)?.text).toBe('stopped by refs/fleet/stop/all (release freeze)')
    f.clearStop('all')
    r = f.run()
    expect(f.results().at(-1)?.verdict).toBe('LANDED')
    expect(f.mainSubjects()[0]).toBe('change held')
    expect(before).not.toBe(f.mainSha())
  })

  it('6b. STOP set during the gate: gate-push aborts under the lease, main is unchanged, the lease is let go, the ref stays and lands after', () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('mid', { 'apps/web/src/b.ts': 'b\n' })
    // the stop arrives while the (stand-in) gate runs: after the broker's own two looks, before the push
    writeFileSync(join(f.ctl, 'during'), f.stopLine('all', 'stop in the middle'))
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.gateRuns()).toHaveLength(1) // the gate did run
    expect(f.mainSha()).toBe(before)
    expect(f.results().map((x) => x.verdict)).toEqual(['STOPPED'])
    expect(f.results()[0]?.text).toBe('stopped by refs/fleet/stop/all (stop in the middle)')
    expect(f.lease()).toBe('')
    expect(f.readyRefs()).toEqual(['refs/heads/ready/cyclops/mid'])
    expect(f.wtLeft()).toEqual([])
    f.clearStop('all')
    f.run()
    expect(f.results().map((x) => x.verdict)).toEqual(['STOPPED', 'LANDED'])
    expect(f.mainSubjects()[0]).toBe('change mid')
  })

  it("7. main moving during the gate is gate-push's requeue; the broker lands the rebased commit and never pushes a stale sha", () => {
    const f = fixture()
    f.ready('race', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(join(f.ctl, 'plan'), 'typecheck\nvitest suites\n') // a change that ran a suite: a moved main means the gate again
    writeFileSync(join(f.ctl, 'during'), f.otherPushesToMain('apps/web/src/other.ts'))
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.mainSubjects().slice(0, 3)).toEqual(['change race', 'other work', 'base'])
    expect(f.gateRuns()).toHaveLength(2) // gated again on the new main
    const top = f.mainSha()
    expect(f.results().at(-1)).toMatchObject({ verdict: 'LANDED' })
    expect(f.results().at(-1)?.text.startsWith(top.slice(0, 12))).toBe(true)
    // gate-push is what pushed it: its own line says so, with the sha now on main, and the first gated sha is not on main
    const glog = readFileSync(
      join(
        f.p('state/logs'),
        readdirSync(f.p('state/logs')).find((n) => n.endsWith('.log') && n.startsWith('gate-')) ?? '',
      ),
      'utf8',
    )
    expect(glog).toContain(`gate-push: pushed ${top}`)
    expect(f.lease()).toBe('')
  })

  it('8. a red gate is REFUSED with the first failing test name and no retry; an unchanged tip is not picked again; a new tip is', () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('red', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(
      join(f.ctl, 'fail'),
      'noise\n FAIL  |scripts| scripts/x.test.ts > the broken thing\n FAIL  |scripts| scripts/y.test.ts > another\n',
    )
    f.run()
    expect(f.results().map((x) => x.verdict)).toEqual(['REFUSED'])
    expect(f.results()[0]?.text).toContain('the broken thing')
    expect(f.results()[0]?.text).not.toContain('another')
    expect(f.gateRuns()).toHaveLength(1)
    expect(f.mainSha()).toBe(before)
    expect(f.readyRefs()).toEqual(['refs/heads/ready/cyclops/red']) // kept
    expect(f.lease()).toBe('')
    f.run()
    f.run()
    expect(f.gateRuns()).toHaveLength(1) // no retry, ever
    expect(f.results()).toHaveLength(1)
    // the owner fixes it and pushes a new tip
    rmSync(join(f.ctl, 'fail'))
    f.ready('red', { 'apps/web/src/b.ts': 'fixed\n' }, { when: T0 + 9 })
    f.run()
    expect(f.results().map((x) => x.verdict)).toEqual(['REFUSED', 'LANDED'])
  })

  it('9. the kill switch means no work, and it is looked at between refs', () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('a1', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 })
    f.ready('a2', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 + 1 })
    writeFileSync(f.p('off'), '')
    let r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results()).toEqual([])
    expect(f.gateRuns()).toEqual([])
    expect(f.wtLeft()).toEqual([])
    expect(f.mainSha()).toBe(before)
    expect(f.readyRefs()).toHaveLength(2)
    expect(readFileSync(f.p('state/last-pass'), 'utf8')).toContain('off')
    expect(f.run(['status']).out).toContain('kill switch: ON')
    rmSync(f.p('off'))
    // switched on while the first one is in the gate: the first finishes, the second is not started
    writeFileSync(join(f.ctl, 'during'), `touch '${f.p('off')}'`)
    r = f.run()
    expect(f.results().map((x) => `${x.id} ${x.verdict}`)).toEqual(['cyclops/a1 LANDED'])
    expect(f.readyRefs()).toEqual(['refs/heads/ready/cyclops/a2'])
    expect(f.gateRuns()).toHaveLength(1)
  })

  it('10. no /Users/ path and no token in any post, result or ref line, whatever the gate prints', () => {
    const f = fixture()
    const sha40 = 'a'.repeat(40)
    const gates = [
      `${MAC_HOME}/work/a.test.ts`,
      'gh' + 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      sha40,
      'sk' + '-abcdef0123456789abcdef0123',
    ]
    f.ready('leaky', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(
      join(f.ctl, 'fail'),
      ` FAIL  |scripts| ${gates.join(' ')} > fails at /home/alex/x and /private/var/folders/aa/bb\n`,
    )
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    const shown = f.lines(f.p('state/results.tsv'), f.p('posts.log')) + f.fleetLine()
    for (const bad of ['/Users/', '/home/', '/private/', 'ghp_', 'sk-abcdef', sha40]) expect(shown).not.toContain(bad)
    expect(f.results()[0]?.verdict).toBe('REFUSED')
    // and the landed line
    expect(f.run(['status']).out).not.toContain('/Users/')
    // the post command is told the text, one line
    expect(f.postLines()).toHaveLength(1)
  })

  it("status prints the queue (with each ref's state) and only the last 10 results, and says so when origin cannot be reached", () => {
    const f = fixture()
    f.ready('waiting', { 'scripts/g.sh': 'g\n' }, { when: T0, approve: false })
    f.ready('plain', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 + 1 })
    f.stop('plain', 'hold') // so it stays in the queue, STOPPED
    f.run()
    mkdirSync(f.p('state'), { recursive: true })
    const seeded = Array.from(
      { length: 12 },
      (_, i) => `${1_760_000_000 + i}\tcyclops/s${i}\t${'0'.repeat(40)}\tREFUSED\tseed ${i}\n`,
    ).join('')
    writeFileSync(f.p('state/results.tsv'), seeded + readFileSync(f.p('state/results.tsv'), 'utf8'))
    const r = f.run(['status'])
    expect(r.code, r.err).toBe(0)
    expect(r.out).toMatch(/queue \(oldest first\):\n {2}cyclops\/waiting [0-9a-f]{7} WAITING: waiting for approval/)
    expect(r.out).toMatch(/cyclops\/plain [0-9a-f]{7} STOPPED: stopped by refs\/fleet\/stop\/plain \(hold\)/)
    const tail = r.out.split('last 10 results:\n')[1]?.split('\n').filter(Boolean) ?? []
    expect(tail).toHaveLength(10)
    expect(tail.join('\n')).not.toContain('seed 0')
    expect(tail.join('\n')).not.toContain('seed 1 ')
    expect(tail.join('\n')).toContain('cyclops/plain')
    expect(r.out).not.toContain('/Users/')
    // origin gone: exit 1 and a plain line, never an empty queue
    const gone = f.run(['status'], { LAND_BROKER_REPO: f.p('mach'), HOME: f.env.HOME ?? '' })
    expect(gone.code).toBe(0) // this checkout still has its origin
    f.ok(f.repo, 'remote', 'set-url', 'origin', f.p('no-such-origin.git'))
    const bad = f.run(['status'])
    expect(bad.code).toBe(1)
    expect(bad.out).toContain('cannot reach origin')
    expect(bad.out).not.toContain('(empty)')
  })

  it('--dry decides and prints, and changes nothing: no result, no stamp, no gate, no post, no ready-ref delete, no worktree left', () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('dry', { 'apps/web/src/b.ts': 'b\n' })
    f.ready('drygi', { 'scripts/q.sh': 'q\n' }, { when: T0 + 1, approve: false })
    const r = f.run(['run', '--once', '--dry'])
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain('cyclops/dry')
    expect(r.out).toContain('would run the fast gate and land it')
    expect(r.out).toContain('WAITING waiting for approval')
    expect(f.results()).toEqual([])
    expect(f.gateRuns()).toEqual([])
    expect(f.postLines()).toEqual([])
    expect(f.mainSha()).toBe(before)
    expect(f.readyRefs()).toHaveLength(2)
    expect(f.ok(f.origin, 'for-each-ref', 'refs/personal-ok/', 'refs/fleet/')).toBe('')
    expect(f.wtLeft()).toEqual([])
  })

  it('a commit without a Verified: trailer, a merge commit and a conflicting branch are each REFUSED with their step named', () => {
    const f = fixture()
    f.ok(f.repo, 'config', 'talos.verifiedTrailer', 'enforce') // the same switch pre-push reads: only enforce refuses
    f.ready('notrailer', { 'apps/web/src/b.ts': 'b\n' }, { trailer: null, when: T0 })
    // a merge commit: two branches merged on the machine
    f.ok(f.mach, 'fetch', '-q', 'origin')
    f.ok(f.mach, 'checkout', '-q', '-B', 'm1', 'origin/main')
    f.put(f.mach, 'apps/web/src/m1.ts', '1\n')
    f.ok(f.mach, 'add', '-A')
    f.commitAt(f.mach, 'm1\n\nVerified: none - fixture', T0)
    f.ok(f.mach, 'checkout', '-q', '-B', 'm2', 'origin/main')
    f.put(f.mach, 'apps/web/src/m2.ts', '2\n')
    f.ok(f.mach, 'add', '-A')
    f.commitAt(f.mach, 'm2\n\nVerified: none - fixture', T0)
    f.ok(f.mach, 'merge', '-q', '--no-ff', '-m', 'merge them\n\nVerified: none - fixture', 'm1')
    f.ok(f.mach, 'push', '-q', '-f', '--no-verify', 'origin', 'HEAD:refs/heads/ready/cyclops/merged')
    // a conflict: the ref and a main commit both change docs/a.md
    f.ready('clash', { 'docs/a.md': 'mine\n' }, { when: T0 + 2 })
    f.run(['run', '--once'], {})
    f.ok(f.other, 'pull', '-q')
    f.put(f.other, 'docs/a.md', 'theirs\n')
    f.ok(f.other, 'add', '-A')
    f.ok(f.other, 'commit', '-qm', 'docs change')
    f.ok(f.other, 'push', '-q', 'origin', 'HEAD:main')
    f.ready('clash2', { 'docs/a.md': 'mine again\n' }, { when: T0 + 3 })
    // main moved after clash2 was cut: make it conflict by rewinding the ref's base
    f.ok(f.mach, 'checkout', '-q', '-B', 'cl', `${f.mainSha()}~1`)
    f.put(f.mach, 'docs/a.md', 'conflicting\n')
    f.ok(f.mach, 'add', '-A')
    f.commitAt(f.mach, 'conflicting\n\nVerified: none - fixture', T0 + 4)
    f.ok(f.mach, 'push', '-q', '-f', '--no-verify', 'origin', 'HEAD:refs/heads/ready/cyclops/clash3')
    f.stamp(f.ok(f.mach, 'rev-parse', 'HEAD'))
    f.run()
    const byId = Object.fromEntries(f.results().map((x) => [x.id, x]))
    expect(byId['cyclops/notrailer']?.text).toContain('Verified: trailer')
    expect(byId['cyclops/merged']?.text).toContain('merge commit')
    expect(byId['cyclops/clash3']?.text).toContain('does not rebase')
    for (const k of ['cyclops/notrailer', 'cyclops/merged', 'cyclops/clash3']) expect(byId[k]?.verdict).toBe('REFUSED')
    expect(f.wtLeft()).toEqual([])
  })

  it('a commit without a Verified: trailer is only logged by default (observe, as pre-push) and lands; talos.verifiedTrailer=enforce refuses it', () => {
    const f = fixture()
    f.ready('bare', { 'apps/web/src/b.ts': 'b\n' }, { trailer: null })
    let r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => `${x.id} ${x.verdict}`)).toEqual(['cyclops/bare LANDED'])
    expect(f.brokerLog()).toMatch(/verified-trailer: .*(lack|no|without|missing)/i) // the miss is a log line
    expect(readFileSync(f.p('state/verified-trailer.log'), 'utf8')).not.toBe('')
    // the same ref with the same switch pre-push reads set to enforce is refused
    const g = fixture()
    g.ok(g.repo, 'config', 'talos.verifiedTrailer', 'enforce')
    g.ready('bare', { 'apps/web/src/b.ts': 'b\n' }, { trailer: null })
    r = g.run()
    expect(r.code, r.err).toBe(0)
    expect(g.results().map((x) => `${x.id} ${x.verdict}`)).toEqual(['cyclops/bare REFUSED'])
    expect(g.results()[0]?.text).toContain('Verified: trailer')
    expect(g.gateRuns()).toEqual([])
  })

  it('LANDED and REFUSED each publish refs/fleet/land/<machine>/<name> as "<VERDICT> <tip7> <text>"', () => {
    const f = fixture()
    const good = f.ready('good', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 })
    const bad = f.ready('bad', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 + 1 })
    writeFileSync(join(f.ctl, 'fail'), 'gate: boom\n')
    // the first ref to run fails the gate, so run them one pass at a time: land "good" first
    rmSync(join(f.ctl, 'fail'))
    f.ok(f.origin, 'update-ref', '-d', 'refs/heads/ready/cyclops/bad')
    let r = f.run()
    expect(r.code, r.err).toBe(0)
    const landed = f.ok(f.origin, 'log', '-1', '--format=%s', 'refs/fleet/land/cyclops/good')
    expect(landed).toMatch(new RegExp(`^LANDED ${good.slice(0, 7)} ${f.mainSha().slice(0, 12)}`))
    expect(f.ok(f.origin, 'show', 'refs/fleet/land/cyclops/good:headline')).toBe(landed)
    expect(f.ok(f.origin, 'rev-list', '--parents', '-n', '1', 'refs/fleet/land/cyclops/good').split(' ')).toHaveLength(
      1,
    )
    // a REFUSED ref
    f.ok(f.mach, 'push', '-q', '-f', '--no-verify', 'origin', `${bad}:refs/heads/ready/cyclops/bad`)
    f.approve('cyclops', 'bad', bad)
    writeFileSync(join(f.ctl, 'fail'), 'gate: boom\n')
    r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().at(-1)?.verdict).toBe('REFUSED')
    const refused = f.ok(f.origin, 'log', '-1', '--format=%s', 'refs/fleet/land/cyclops/bad')
    expect(refused).toMatch(new RegExp(`^REFUSED ${bad.slice(0, 7)} gate:`))
    expect(f.ok(f.origin, 'show', 'refs/fleet/land/cyclops/bad:headline')).toBe(refused)
    expect(f.fleetLine()).toContain('REFUSED') // the per-machine line is still published
  })

  it('a push failure of the per-ref result ref is only a WARN: the ref still lands and the machine line is published', () => {
    const f = fixture()
    const hook = join(f.origin, 'hooks/pre-receive')
    writeFileSync(
      hook,
      '#!/bin/sh\nwhile read o n ref; do case "$ref" in refs/fleet/land/*) echo no >&2; exit 1;; esac; done\n',
      { mode: 0o755 },
    )
    f.ready('warnme', { 'apps/web/src/b.ts': 'b\n' })
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => `${x.id} ${x.verdict}`)).toEqual(['cyclops/warnme LANDED'])
    expect(f.brokerLog()).toContain('WARN: the result could not be pushed to refs/fleet/land/cyclops/warnme')
    expect(f.ok(f.origin, 'for-each-ref', 'refs/fleet/land/')).toBe('')
    expect(f.fleetLine()).toContain('LANDED')
  })

  it('a pre-land failure is REFUSED before the gate; the pre-land checks and the gate run in a clean environment', () => {
    const f = fixture({ THREAD_SENTINEL: 'owner-thread-secret-value' })
    const envOut = f.p('pre-env.txt')
    f.ready('pre', { 'apps/web/src/b.ts': 'b\n' })
    let r = f.run(['run', '--once'], {
      LAND_BROKER_PRE_CMD: `env > '${envOut}'; echo "broker: pre-land: biome failed"; exit 1`,
    })
    expect(r.code, r.err).toBe(0)
    expect(f.results()[0]).toMatchObject({ verdict: 'REFUSED', text: 'pre-land: biome failed' })
    expect(f.gateRuns()).toEqual([])
    const pre = readFileSync(envOut, 'utf8')
    expect(pre).toContain('TALOS_MACHINE=delphi')
    expect(pre).not.toContain('THREAD_SENTINEL')
    // and the gate itself, on a new tip
    f.ready('pre', { 'apps/web/src/b.ts': 'again\n' }, { when: T0 + 1 })
    r = f.run(['run', '--once'], { THREAD_SENTINEL: 'owner-thread-secret-value' })
    expect(f.results().at(-1)?.verdict).toBe('LANDED')
    const genv = readFileSync(join(f.ctl, 'gate-env'), 'utf8')
    expect(genv).not.toContain('THREAD_SENTINEL')
    expect(genv).not.toContain('TALOS_APP_HOME')
  })

  it('hostile ready-ref names are skipped, never run or made into a folder', () => {
    const f = fixture()
    const tip = f.ready('fine', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 + 1 })
    for (const bad of ['x;touch${IFS}pwned', '$(id)', '..x', 'a..b', "it's", 'a.lock']) {
      const r = f.git(f.mach, 'push', '-q', '--no-verify', 'origin', `${tip}:refs/heads/ready/cyclops/${bad}`)
      if (r.status !== 0) continue // git itself refused the name
    }
    f.git(f.mach, 'push', '-q', '--no-verify', 'origin', `${tip}:refs/heads/ready/Bad_Machine/x`)
    f.git(f.mach, 'push', '-q', '--no-verify', 'origin', `${tip}:refs/heads/ready/loose`)
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(existsSync(join(f.T, 'pwned'))).toBe(false)
    expect(existsSync(join(f.p('wt'), 'pwned'))).toBe(false)
    expect(f.results().map((x) => x.id)).toEqual(['cyclops/fine'])
    expect(f.brokerLog()).toContain('skipped a ready ref')
  })

  it('two passes at once: the second finds the first running and does nothing; the ref lands once', async () => {
    const f = fixture()
    f.ready('once', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(join(f.ctl, 'during'), 'sleep 4')
    const first = spawn('bash', [BROKER, 'run', '--once'], { cwd: f.T, env: f.env, stdio: 'ignore' })
    const done = new Promise<number | null>((res) => first.on('close', res))
    for (let i = 0; i < 200 && !existsSync(join(f.ctl, 'gate.log')); i++)
      await new Promise((r) => setTimeout(r, scaled(100)))
    expect(existsSync(join(f.ctl, 'gate.log'))).toBe(true) // the first is inside its gate
    const second = f.run()
    expect(second.code, second.err).toBe(0)
    expect(f.brokerLog()).toContain('another pass is running')
    expect(await done).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
    expect(f.gateRuns()).toHaveLength(1)
    expect(f.mainSubjects().filter((s) => s === 'change once')).toHaveLength(1)
    expect(existsSync(f.p('state/run.lock'))).toBe(false)
  })

  it('a pass killed midway leaves a lock and a worktree that the next pass clears, and then lands the ref', async () => {
    const f = fixture()
    f.ready('killed', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(join(f.ctl, 'during'), 'sleep 30')
    const first = spawn('bash', [BROKER, 'run', '--once'], { cwd: f.T, env: f.env, stdio: 'ignore', detached: true })
    const closed = new Promise((res) => first.on('close', res))
    for (let i = 0; i < 200 && !existsSync(join(f.ctl, 'gate.log')); i++)
      await new Promise((r) => setTimeout(r, scaled(100)))
    // the whole pass is killed hard, its gate and all (no trap runs)
    spawnSync('pkill', ['-KILL', '-g', String(first.pid)])
    await closed
    expect(existsSync(f.p('state/run.lock'))).toBe(true)
    expect(f.wtLeft()).toEqual(['broker-killed'])
    expect(f.results()).toEqual([])
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.brokerLog()).toContain('taking it over')
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
    expect(f.wtLeft()).toEqual([])
    expect(f.lease()).toBe('')
  })

  it('deliver: the text goes to LAND_BROKER_POST as one cleaned argument; unset means the log only; a failing post is logged, not lost', () => {
    const f = fixture()
    let r = f.run([
      'deliver',
      'REFUSED',
      `x: failed in ${MAC_HOME}/a with gh${''}p_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\nsecond line`,
    ])
    expect(r.code, r.err).toBe(0)
    const l = f.postLines()
    expect(l).toHaveLength(1)
    expect(l[0]).toMatch(/^REFUSED\|0\|x: failed in <path> with <token> second line$/)
    r = f.run(['deliver', 'LANDED', 'quiet'], { LAND_BROKER_POST: '' })
    expect(r.code).toBe(0)
    expect(f.brokerLog()).toContain('post (log only')
    r = f.run(['deliver', 'STOPPED', 'x'], { LAND_BROKER_POST: 'false' })
    expect(r.code).toBe(1)
    expect(f.brokerLog()).toContain('the post command failed')
  })

  it('refuses to run without a fleet machine name, and without --once', () => {
    const f = fixture()
    expect(f.run(['run'], {}).code).toBe(2)
    const e = spawnSync('bash', [BROKER, 'run', '--once'], {
      cwd: f.T,
      env: { ...f.env, TALOS_MACHINE: '' },
      encoding: 'utf8',
    })
    expect(e.status).toBe(2)
    expect(e.stderr).toContain('TALOS_MACHINE')
  })
})
