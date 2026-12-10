// scripts/land-broker.sh, for real: a fake origin (bare, in a mkdtemp folder), the broker's checkout, a machine that pushes
// ready/<machine>/<name> branches, and the real scripts (the broker, gate-push.sh, the personal-data scan and stamp, the
// Verified trailer check, the fleet line, the heavy lock). Only the gate itself is a stand-in: scripts/gate.sh in the fake
// repo runs gate-push.sh for --push and otherwise writes down that it ran, so a landing takes seconds, not minutes.
// Nothing here reaches a real origin, a real ~/.config or the real private list: HOME is a folder of the test's own, the
// private list is a made-up one (personal-watch-fixture.ts), and the post command is a script that writes to a file.
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { killPid } from '../packages/testkit/src/pid-guard.ts'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { gateTestEnv } from './gate-test-env'
import { FAKE, RULES } from './personal-watch-fixture'

const here = dirname(fileURLToPath(import.meta.url))
const BROKER = join(here, 'land-broker.sh')
vi.setConfig({ testTimeout: scaled(90_000), hookTimeout: scaled(90_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** The stand-in gate: --push is the real gate-push.sh; everything else is written down, then does what the test's files say. */
const STUB_GATE = `#!/bin/bash
if [ "$1" = --push ]; then
  shift
  bash "$(dirname "$0")/gate-push.sh" "$@"
  rc=$?
  # a TERM that reaches the broker right after the push (the test asks for it): the window between the push and the result
  [ -f "$STUB_CTL/term-after-push" ] && kill -TERM "$(cat "$STUB_CTL/broker.pid")"
  exit $rc
fi
case " $* " in
  *" --plan "*) if [ -f "$STUB_CTL/plan" ]; then cat "$STUB_CTL/plan"; else echo typecheck; fi; exit 0 ;;
  *" --readers "*) exit 0 ;;
esac
echo "gate $*" >> "$STUB_CTL/gate.log"
env > "$STUB_CTL/gate-env"
case " $* " in *" --checks-only "*) exit 0 ;; esac
if [ -f "$STUB_CTL/during" ]; then cmd="$(cat "$STUB_CTL/during")"; rm -f "$STUB_CTL/during"; sh -c "$cmd"; fi
if [ -f "$STUB_CTL/fail" ]; then cat "$STUB_CTL/fail"; exit 1; fi
exit 0
`

/** Runs a shell line in a folder (the stand-in machines' own pushes). */
const execSyncIn = (cwd: string, line: string) => {
  const r = spawnSync('sh', ['-c', line], { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`${line}: ${r.stderr}`)
}

/** A macOS home path, built here so the file holds no such literal (the personal check reads files line by line). */
const MAC_HOME = ['', 'Users', 'zed'].join('/')
const DAY = 86_400
const T0 = 1_760_000_000 // commit times of the ready refs: older first

function fixture(extraEnv: Record<string, string> = {}) {
  const T = mkdtempSync(join(tmpdir(), 'lb-'))
  dirs.push(T)
  const p = (...a: string[]) => join(T, ...a)
  const home = p('home')
  const ctl = p('ctl')
  for (const d of [home, ctl]) mkdirSync(d, { recursive: true })
  writeFileSync(
    join(home, '.gitconfig'),
    '[user]\n\tname = Alex Example\n\temail = alex@example.com\n[protocol "file"]\n\tallow = always\n[init]\n\tdefaultBranch = main\n[maintenance]\n\tauto = false\n',
  )
  writeFileSync(p('list.txt'), RULES)
  const posts = p('posts.log')
  writeFileSync(
    p('post.sh'),
    `#!/bin/sh\nprintf '%s|%s|%s\\n' "$LAND_BROKER_KIND" "$LAND_BROKER_SILENT" "$1" >> '${posts}'\n`,
  )
  const env = gateTestEnv({
    HOME: home,
    TALOS_MACHINE: 'delphi',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Alex Example',
    GIT_AUTHOR_EMAIL: 'alex@example.com',
    GIT_COMMITTER_NAME: 'Alex Example',
    GIT_COMMITTER_EMAIL: 'alex@example.com',
    LAND_BROKER_REPO: p('repo'),
    LAND_BROKER_WT_ROOT: p('wt'),
    LAND_BROKER_STATE: p('state'),
    LAND_BROKER_APPROVE_DIR: p('approve'),
    LAND_BROKER_TEST_WRAP: '', // the seatbelt has its own tests (broker-sandbox.test.ts); most of these run the stand-in gate
    LAND_BROKER_LOG: p('broker.log'),
    LAND_BROKER_OFF: p('off'),
    LAND_BROKER_LIST: p('list.txt'),
    LAND_BROKER_POST: `bash ${p('post.sh')}`,
    LAND_BROKER_PRE_CMD: 'true',
    LAND_BROKER_PREPARE: 'true',
    LAND_BROKER_PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    LAND_BROKER_KEEP_ENV: 'STUB_CTL',
    LAND_BROKER_ARTIFACTS: p('artifacts'),
    STUB_CTL: ctl,
    TALOS_CI_CACHE: p('cache'),
    TALOS_HEAVY_GUARD: '/nonexistent',
    ...extraEnv,
  })
  const git = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, env, encoding: 'utf8' })
  const ok = (cwd: string, ...a: string[]) => {
    const r = git(cwd, ...a)
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const put = (dir: string, file: string, text: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  // the repository: a base commit with the stand-in gate and the real push scripts, a bare origin, the broker's checkout
  const seed = p('seed')
  mkdirSync(seed)
  ok(seed, 'init', '-q', '-b', 'main')
  for (const f of [
    'gate-push.sh',
    'talos-machine.sh',
    'path-fold.sh',
    'gate-inputs.txt',
    'pre-push.sh',
    'check-no-personal.sh',
    'denylist.generic.txt',
    'verified-trailer.sh',
    'fleet-names.sh',
    'fleet-stop.sh',
    'fleet-state-push.sh',
    'check-ref-personal.sh',
    'stamp-personal-ok.sh',
    'heavy-lock.sh',
  ])
    put(seed, `scripts/${f}`, readFileSync(join(here, f), 'utf8'))
  cpSync(join(here, 'gate'), join(seed, 'scripts/gate'), { recursive: true })
  cpSync(join(here, 'ci-local'), join(seed, 'scripts/ci-local'), { recursive: true })
  put(seed, 'scripts/gate.sh', STUB_GATE)
  cpSync(join(here, '..', '.githooks'), join(seed, '.githooks'), { recursive: true })
  put(seed, 'apps/web/src/a.ts', 'x\n')
  put(seed, 'docs/a.md', 'a\n')
  put(seed, '.gitignore', 'node_modules\nscripts/personal-denylist.txt\n')
  ok(seed, 'add', '-A')
  ok(seed, 'commit', '-qm', 'base')
  ok(T, 'clone', '-q', '--bare', seed, p('origin.git'))
  const origin = p('origin.git')
  ok(T, 'clone', '-q', origin, p('repo'))
  ok(T, 'clone', '-q', origin, p('mach')) // the machine that pushes finished branches
  ok(T, 'clone', '-q', origin, p('other')) // somebody else pushing to main
  const mach = p('mach')
  // the machine's real pre-push hook: STOP refs go through it (fleet-stop.sh), never --no-verify. Approve refs are pushed with
  // --no-verify (the hook does not let them through; the approval is going to move off origin)
  ok(mach, 'config', 'core.hooksPath', join(mach, '.githooks'))
  const other = p('other')
  const repo = p('repo')

  const commitAt = (cwd: string, msg: string, when: number) =>
    spawnSync('git', ['commit', '-q', '-m', msg], {
      cwd,
      env: { ...env, GIT_AUTHOR_DATE: `${when} +0000`, GIT_COMMITTER_DATE: `${when} +0000` },
      encoding: 'utf8',
    })
  /** The approval file Pantheon writes on this Mac: "<tip> <base>", the folder 0700, the file 0600. Base defaults to main as it is now. */
  const approve = (machine: string, name: string, tip: string, base?: string, content?: string) => {
    const dir = p('approve')
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o700)
    const file = join(dir, `${machine}__${name}`)
    rmSync(file, { force: true })
    writeFileSync(file, content ?? `${tip} ${base ?? ok(origin, 'rev-parse', 'main')}\n`, { mode: 0o600 })
    chmodSync(file, 0o600)
    return file
  }
  /** A finished branch pushed to refs/heads/ready/<machine>/<name>; returns its tip. Each starts from origin's main as it is now. */
  const ready = (
    name: string,
    files: Record<string, string>,
    o: {
      when?: number
      machine?: string
      trailer?: string | null
      approve?: boolean
      /** the checks-only stamp pushed beside the ref: the gate's own version (default), none, one of an old gate, or one of the parent */
      stamp?: 'good' | 'none' | 'old-gate' | 'other-tip' | 'main-gate'
    } = {},
  ) => {
    ok(mach, 'fetch', '-q', 'origin')
    ok(mach, 'checkout', '-q', '-B', `w-${name.replace(/[^A-Za-z0-9]/g, '_')}`, 'origin/main')
    for (const [f, t] of Object.entries(files)) put(mach, f, t)
    ok(mach, 'add', '-A')
    const trailer = o.trailer === undefined ? 'Verified: none - fixture' : o.trailer
    const c = commitAt(mach, `change ${name}${trailer ? `\n\n${trailer}` : ''}`, o.when ?? T0)
    if (c.status !== 0) throw new Error(c.stderr)
    ok(mach, 'push', '-q', '-f', '--no-verify', 'origin', `HEAD:refs/heads/ready/${o.machine ?? 'cyclops'}/${name}`) // a ready branch is gated by the broker, not by the hook
    const tip = ok(mach, 'rev-parse', 'HEAD')
    if (o.approve !== false) approve(o.machine ?? 'cyclops', name, tip)
    if ((o.stamp ?? 'good') !== 'none') stamp(tip, o.stamp ?? 'good')
    return tip
  }
  /** What scripts/gate.sh --checks-only writes and a machine pushes beside its ready ref: refs/checks-ok/<tip>, made by the real helper in the machine's clone. */
  const stamp = (tip: string, kind: 'good' | 'old-gate' | 'other-tip' | 'main-gate' = 'good') => {
    const sh = (...a: string[]) => {
      const r = spawnSync('bash', [join(mach, 'scripts/gate/checks-stamp.sh'), ...a], {
        cwd: mach,
        env,
        encoding: 'utf8',
      })
      if (r.status !== 0) throw new Error(`checks-stamp ${a.join(' ')}: ${r.stderr}`)
      return r.stdout.trim()
    }
    const own = sh('version', tip)
    const version = kind === 'old-gate' ? '0123456789abcdef' : kind === 'main-gate' ? sh('version', 'origin/main') : own
    const target = kind === 'other-tip' ? ok(mach, 'rev-parse', `${tip}^`) : tip
    sh('write', target, version)
    // through the machine's real pre-push hook (the branch is on origin already, so only the stamp is in this push); a stamp made to be
    // refused by the hook (another tip's, under this tip's name) goes round it, so the broker's own look is what is tested
    ok(
      mach,
      'push',
      '-q',
      '-f',
      ...(kind === 'other-tip' ? ['--no-verify'] : []),
      'origin',
      `refs/checks-ok/${target}:refs/checks-ok/${tip}`,
    )
  }
  /** The helper scripts, run in the machine's clone: its real hook checks what they push. */
  const helper = (script: string, ...args: string[]) => {
    const r = spawnSync('bash', [join(mach, 'scripts', script), ...args], { cwd: mach, env, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`${script} ${args.join(' ')}: ${r.stderr}`)
  }
  const stop = (name: string, reason: string) => helper('fleet-stop.sh', name, reason)
  const clearStop = (name: string) => helper('fleet-stop.sh', '--clear', name)
  /** The same stop, as a shell line for the stand-in gate to run in the middle of a gate (its clean environment: HOME and PATH). */
  const stopLine = (name: string, reason: string) => `cd '${mach}' && bash scripts/fleet-stop.sh ${name} '${reason}'`
  const otherPushesToMain = (file: string) =>
    `cd '${other}' && git pull -q && mkdir -p '${dirname(file)}' && echo moved > '${file}' && git add -A && git commit -qm 'other work' && git push -q origin HEAD:main`

  const run = (args: string[] = ['run', '--once'], e: Record<string, string> = {}) => {
    const r = spawnSync('bash', [BROKER, ...args], { cwd: T, env: { ...env, ...e }, encoding: 'utf8' })
    return { code: r.status, out: r.stdout, err: r.stderr }
  }
  const mainSha = () => ok(origin, 'rev-parse', 'main')
  const mainSubjects = () => ok(origin, 'log', '--first-parent', '--format=%s', 'main').split('\n')
  const readyRefs = () =>
    ok(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/ready/').split('\n').filter(Boolean)
  const results = () =>
    existsSync(p('state/results.tsv'))
      ? readFileSync(p('state/results.tsv'), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const [ts, id, tip, verdict, text] = l.split('\t')
            return { ts, id, tip, verdict, text }
          })
      : []
  const postLines = () => (existsSync(posts) ? readFileSync(posts, 'utf8').split('\n').filter(Boolean) : [])
  const gateRuns = () =>
    existsSync(join(ctl, 'gate.log'))
      ? readFileSync(join(ctl, 'gate.log'), 'utf8')
          .split('\n')
          .filter((l) => l && !l.includes('--checks-only'))
      : []
  const fleetLine = () => ok(origin, 'show', 'refs/fleet/delphi:headline')
  const wtLeft = () => (existsSync(p('wt')) ? readdirSync(p('wt')).filter((n) => n !== 'broker-pin') : []) // the pinned checkout stays
  const brokerLog = () => (existsSync(p('broker.log')) ? readFileSync(p('broker.log'), 'utf8') : '')
  const lease = () => ok(origin, 'ls-remote', origin, 'refs/locks/push')
  const lines = (...paths: string[]) => paths.map((x) => (existsSync(x) ? readFileSync(x, 'utf8') : '')).join('\n')
  return {
    T,
    p,
    env,
    ctl,
    origin,
    repo,
    mach,
    other,
    git,
    ok,
    put,
    ready,
    stamp,
    approve,
    stop,
    clearStop,
    stopLine,
    otherPushesToMain,
    run,
    mainSha,
    mainSubjects,
    readyRefs,
    results,
    postLines,
    gateRuns,
    fleetLine,
    wtLeft,
    brokerLog,
    lease,
    lines,
    commitAt,
  }
}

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
      'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      sha40,
      'sk-abcdef0123456789abcdef0123',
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
      `x: failed in ${MAC_HOME}/a with ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\nsecond line`,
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

/** The broker, started and left running, so a test can signal it: the child is its own process group; its pid goes where the stand-in gate reads it. */
function startBroker(f: ReturnType<typeof fixture>, extra: Record<string, string> = {}) {
  const child = spawn('bash', [BROKER, 'run', '--once'], {
    cwd: f.T,
    env: { ...f.env, ...extra },
    stdio: 'ignore',
    detached: true,
  })
  writeFileSync(join(f.ctl, 'broker.pid'), String(child.pid))
  const closed = new Promise<number | null>((res) => child.on('close', res))
  return { child, closed }
}
async function waitForFile(file: string) {
  for (let i = 0; i < 400 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, scaled(100)))
  expect(existsSync(file), `${file} never appeared`).toBe(true)
}
/** A change to a helper on origin's main (the broker runs its helpers from main, pinned): put before the first ready() so approvals are read after it. */
function changeHelperOnMain(f: ReturnType<typeof fixture>, helper: string, prepend: string) {
  f.ok(f.other, 'pull', '-q')
  const file = join(f.other, 'scripts', helper)
  const lines = readFileSync(file, 'utf8').split('\n')
  lines.splice(1, 0, prepend)
  writeFileSync(file, lines.join('\n'))
  f.ok(f.other, 'add', '-A')
  f.ok(f.other, 'commit', '-qm', `slow ${helper}`)
  f.ok(f.other, 'push', '-q', 'origin', 'HEAD:main')
}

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

  // skip: QUARANTINED 2026-12-09, load race: no pass logged a takeover on 8b5c65b09 in local-ci/check; FOLLOWUPS Q-LBD, fixer Lemnos
  it.skip('several passes started at once on a dead lock: one takes it over, one runs the gate, the rest see it running', async () => {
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

// A shell line that makes a marker file. The path is decoded when the line runs, so no absolute path is in the ref's text: the personal
// scan flags a home path, and the gate's temp folder is under the home.
const touchLine = (path: string) => `touch "$(echo ${Buffer.from(path).toString('base64')} | base64 -d)"`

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
      const d = mkdtempSync(join(tmpdir(), `pnpmfile-${name}-`))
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
