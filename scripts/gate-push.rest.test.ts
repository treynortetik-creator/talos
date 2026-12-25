// Part of what was gate-push.test.ts (helpers: gate-push-helpers.ts).
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeTool } from './fake-tool'
import { setup, TYPECHECK } from './gate-push-helpers'
import { spaceFreeTmp } from './space-free-tmp.ts'

/** bun under the gate: `run` (the whole bridge suite) writes itself down, passes, or fails with BUN_OUT printed */
const stubBun = (r: ReturnType<typeof setup>) =>
  fakeTool(
    join(r.T, 'bin'),
    'bun',
    '#!/bin/sh\ncase "$1" in\n  --version) echo 1.4.4 ;;\n  -e) echo 3.51.0 ;;\n  run | test) echo "bun $* CI=$CI" >> "$CALLS"; [ -n "$BUN_OUT" ] && { printf \'%s\\n\' "$BUN_OUT"; exit 1; } ;;\nesac\nexit 0\n',
  )

describe('the stamp never carries a plan that could not be made', () => {
  it('the gate passes but its --plan fails: refused, no stamp, nothing pushed', () => {
    const r = setup()
    // this change's gate passes, and its --plan exits 3 (as a gate killed while planning would)
    const real = readFileSync(join(r.clone, 'scripts/gate.sh'), 'utf8')
    r.change(r.clone, {
      'scripts/gate-real.sh': real,
      'scripts/gate.sh': `#!/usr/bin/env bash
[ "\${1:-}" = --push ] && { shift; exec bash scripts/gate-push.sh "$@"; }
case " $* " in *" --plan "*) exit 3 ;; esac
exec bash scripts/gate-real.sh "$@"
`,
    })
    const before = r.ok(r.origin, 'rev-parse', 'main')
    const p = r.gatePush()
    expect(p.code, p.err).toBe(1)
    expect(p.err).toContain('its plan could not be printed for the stamp: nothing is pushed')
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
    expect(existsSync(join(r.clone, '.git', 'talos-gate.pass'))).toBe(false)
  })
})

describe('failures already red on main: excused when main names them failing and this change does not reach them', () => {
  const OLD = '|web| test/old.test.ts > old > is red'
  /** Main's tip red in CI (local-ci/check), its log naming the old test failing (as CI's coloured log does), or `log`. */
  const redMain = (
    r: ReturnType<typeof setup>,
    opts: { state?: string; log?: string | null; unreadable?: boolean } = {},
  ) => {
    r.ok(r.clone, 'fetch', '-q', 'origin')
    const tip = r.ok(r.clone, 'rev-parse', 'origin/main')
    const dir = join(r.T, 'statuses')
    mkdirSync(dir, { recursive: true })
    const state = opts.state ?? 'failure'
    writeFileSync(
      join(dir, tip),
      `local-ci/check\t${state}\t${state === 'failure' ? 'failed' : 'passed'} on ci-runner\n`,
    )
    if (opts.unreadable) writeFileSync(join(dir, `${tip}.unreadable`), '')
    const logs = join(r.T, 'cache/logs')
    mkdirSync(logs, { recursive: true })
    const log =
      opts.log === undefined
        ? '\u001b[41m FAIL \u001b[49m \u001b[46m web \u001b[49m test/old.test.ts > old > is red\n'
        : opts.log
    if (log !== null) writeFileSync(join(logs, `${tip.slice(0, 7)}-check.log`), log)
    return { GATE_PUSH_TEST_STATUSES: dir, tip }
  }
  const vitestFails = (names: string[], counted = names.length) =>
    [
      ...names.map((n) => ` FAIL  ${n}`),
      ' Test Files  1 failed | 3 passed (4)',
      `      Tests  ${counted} failed | 9 passed (10)`,
    ].join('\n')
  /**
   * main holds the red test (apps/web/test/old.test.ts, reading ../src/old-helper.ts) and a file this change deletes, so the
   * gate runs the whole web project (a step whose tests the change may not reach); this change is that deletion and `files`
   */
  const withOldTest = (
    r: ReturnType<typeof setup>,
    files: Record<string, string>,
    oldTest = "import { h } from '../src/old-helper.ts'\n",
  ) => {
    r.change(r.clone, {
      'apps/web/test/old.test.ts': oldTest,
      'apps/web/src/old-helper.ts': 'export const h = 1\n',
      'apps/web/src/gone.ts': 'export const g = 1\n',
    })
    r.ok(r.clone, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.ok(r.clone, 'rm', '-q', 'apps/web/src/gone.ts')
    r.change(r.clone, files)
  }
  const passLog = (r: ReturnType<typeof setup>) => {
    const f = join(r.T, 'cache/logs/rebase-pass.tsv')
    return existsSync(f)
      ? readFileSync(f, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => l.split('\t'))
      : []
  }

  it('the only failure is a test red on main that the change does not reach: passes, says so, stamps it and logs it', () => {
    const r = setup()
    withOldTest(r, { 'apps/web/src/b.ts': 'y\n' })
    const { tip, ...env } = redMain(r)
    const p = r.gatePush({ ...env, VPROJ_OUT: vitestFails([OLD]) })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('gate: tests (whole Vitest project: protocol web) failed, EXCUSED')
    const said = `EXCUSED 1 failure(s), failing on main at ${tip.slice(0, 7)} (its newest finished CI verdict) and not reached directly by this change: ${OLD} (apps/web/test/old.test.ts)`
    expect(p.err).toContain(`gate-push: ${said}`)
    expect(p.err).toMatch(/gate-push: pushed [0-9a-f]{40}; EXCUSED 1 failure/) // the landing line
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(r.ok(r.clone, 'rev-parse', 'HEAD'))
    const stamp = readFileSync(join(r.clone, '.git', 'talos-gate.pass'), 'utf8')
    expect(stamp).toContain(`excused_main=${tip}\n`)
    expect(stamp).toContain(`excused=${OLD}\tapps/web/test/old.test.ts\n`)
    const rows = passLog(r)
    expect(rows.map((x) => x[2])).toEqual(['excused'])
    expect(rows[0]?.[4]).toBe(tip.slice(0, 7))
    expect(rows[0]?.[5]).toContain(OLD)
  })

  it('a failure in vitest related is never excused: that step picks a test because it imports a changed file', () => {
    const r = setup()
    withOldTest(r, { 'apps/web/src/b.ts': 'y\n' })
    const before = r.ok(r.origin, 'rev-parse', 'main')
    const { tip: _tip, ...env } = redMain(r)
    const p = r.gatePush({ ...env, VITEST_OUT: vitestFails([OLD]) })
    expect(p.code, p.err).toBe(1)
    expect(p.err).toContain('gate: REFUSED: tests (vitest related) failed (above)')
    expect(p.err).not.toContain('EXCUSED')
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
  })

  it('the change touches that test, or a file it reads: refused, naming which', () => {
    for (const [files, why] of [
      [
        { 'apps/web/test/old.test.ts': "import { h } from '../src/old-helper.ts'\n// mine\n" },
        'this change changes apps/web/test/old.test.ts',
      ],
      [
        { 'apps/web/src/old-helper.ts': 'export const h = 2\n' },
        'changes apps/web/src/old-helper.ts, which apps/web/test/old.test.ts names',
      ],
    ] as const) {
      const r = setup()
      withOldTest(r, files)
      const before = r.ok(r.origin, 'rev-parse', 'main')
      const { tip: _tip, ...env } = redMain(r)
      const p = r.gatePush({ ...env, VPROJ_OUT: vitestFails([OLD]) })
      expect(p.code, p.err).toBe(1)
      expect(p.err).toContain(`not excused: ${OLD} is failing on main`)
      expect(p.err).toContain(why)
      expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
    }
  })

  it('a change too large to be searched: a guard red on main that reads it is not excused', () => {
    const r = setup()
    stubBun(r)
    // 501 changed files with the deletion; the red test says it reads them, which only the search would find
    const many = Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`apps/web/src/many/f${i}.ts`, 'x\n']))
    withOldTest(r, { ...many, 'apps/bridge/notes.md': 'x\n' }, '// gate-reads: apps/web/src/many/*\n')
    const before = r.ok(r.origin, 'rev-parse', 'main')
    const { tip: _tip, ...env } = redMain(r)
    const p = r.gatePush({ ...env, VALL_OUT: vitestFails([OLD]) })
    expect(p.code, p.err).toBe(1)
    expect(p.err).toContain('gate: 501 files changed, more than 500')
    expect(p.err).toContain(`not excused: ${OLD} is failing on main`)
    expect(p.err).toContain('but this change is too large to tell which tests it reaches')
    expect(p.err).not.toContain('EXCUSED')
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
  })

  it('no excuse: main green, its statuses unreadable, its log missing, a failure main does not have, or one the runner counts but no line names', () => {
    const NEW = '|web| test/old.test.ts > old > a new failure'
    for (const [main, out, why] of [
      [{ state: 'success' }, vitestFails([OLD]), 'no failure could be excused: main has no red verdict'],
      [{ unreadable: true }, vitestFails([OLD]), 'no failure could be excused: main has no red verdict'],
      [{ log: null }, vitestFails([OLD]), "no failure could be excused: main's red job check at"],
      [
        {},
        vitestFails([OLD, NEW]),
        `not excused: ${NEW} (apps/web/test/old.test.ts) failed here and is not failing on main`,
      ],
      [
        {},
        vitestFails([OLD], 2),
        'not excused: not only named tests failed: Vitest counts 2 failed test(s), and the log names 1',
      ],
    ] as const) {
      const r = setup()
      withOldTest(r, { 'apps/web/src/b.ts': 'y\n' })
      const before = r.ok(r.origin, 'rev-parse', 'main')
      const { tip: _tip, ...env } = redMain(r, main)
      const p = r.gatePush({ ...env, VPROJ_OUT: out })
      expect(p.code, p.err).toBe(1)
      expect(p.err).toContain(why)
      expect(p.err).not.toContain('EXCUSED')
      expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
    }
  })
})

describe('the whole bridge suite a gate passed is written down for CI to reuse (scripts/ci-local/jobs-check.sh, reuse_gate_step)', () => {
  const results = (r: ReturnType<typeof setup>) => join(r.T, 'cache/gate-results')
  /** the record of `step` for a commit, as key -> values (a key repeats: env.NAME); null when there is none */
  const record = (r: ReturnType<typeof setup>, step: string, sha: string) => {
    const f = join(results(r), sha, step)
    if (!existsSync(f)) return null
    const m = new Map<string, string[]>()
    for (const line of readFileSync(f, 'utf8').split('\n').filter(Boolean)) {
      const i = line.indexOf('=')
      const k = i < 0 ? line : line.slice(0, i)
      m.set(k, [...(m.get(k) ?? []), i < 0 ? '' : line.slice(i + 1)])
    }
    return m
  }
  const BRIDGE = { 'apps/bridge/src/mine.ts': 'export const x = 1\n' } // anything under apps/bridge/ runs the whole bridge suite

  it('Vitest and the bridge run side by side, and every red step is named at the end: nothing pushed or recorded', () => {
    const r = setup()
    stubBun(r)
    r.change(r.clone, { ...BRIDGE, 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush({ VITEST_OUT: 'vitest: red', BUN_OUT: 'bun: red' })
    expect(p.code, p.err).toBe(1)
    expect(
      p.err
        .split('\n')
        .filter((l) => l.startsWith('gate: REFUSED:'))
        .slice(-2),
    ).toEqual([
      'gate: REFUSED: tests (vitest related) failed (above)',
      'gate: REFUSED: tests (the whole bridge suite) failed (above)',
    ])
    expect(p.err).toContain('gate: tests (whole Vitest project: protocol web) ok')
    expect(p.err).not.toContain('gate: passed')
    expect(record(r, 'bun-all', r.ok(r.clone, 'rev-parse', 'HEAD'))).toBeNull()

    // a lane's verdict is its exit status: whatever its file says, and a lane that stops early leaves its output to be read
    const lanes = `say() { echo "gate: $*" >&2; }; IN_LOCK=0; . scripts/gate/side-by-side.sh
      forged() { echo done >"$RED_FILE"; exit 1; }
      killed() { sh -c 'kill -9 $PPID'; }
      refused() { say "the reason"; verdict 67; }
      stopped() { red_add "x failed (above)"; refused; }
      for f in forged killed stopped; do lane_start $f $f; eval "$f=$JOB_PID"; done
      lane_wait forged $forged; lane_wait killed $killed; lane_wait stopped $stopped; verdict`
    const l = spawnSync('bash', ['-c', lanes], { cwd: r.clone, env: r.env, encoding: 'utf8' })
    expect(l.status, l.stderr).toBe(1)
    for (const red of ['the forged steps were red (exit 1)', 'the killed steps did not finish', 'x failed (above)'])
      expect(l.stderr).toContain(`gate: REFUSED: ${red}`)
    expect(l.stderr).toContain('gate: REFUSED: the stopped steps did not finish (exit 67)')
  })

  it('the same tree again: carried over but for the files that always run fresh; never for --full or a dirty tree', () => {
    const r = setup()
    stubBun(r)
    r.change(r.clone, {
      ...BRIDGE,
      'apps/bridge/test/pairing.test.ts': 'x\n',
      'apps/bridge/test/emoji.test.ts': 'x\n',
      'docs/protected-paths.txt': 'x.ts\n',
    })
    const base = r.ok(r.clone, 'rev-parse', 'origin/main')
    const gate = (...a: string[]) =>
      spawnSync('bash', ['scripts/gate.sh', '--base', base, ...a], {
        cwd: r.clone,
        env: { ...r.env, CI: '' },
        encoding: 'utf8',
      })
    const carried = 'gate: tests (the whole bridge suite) carried over from'
    expect(gate().stderr).not.toContain(carried)
    const again = gate()
    expect(again.status, again.stderr).toBe(0)
    expect(again.stderr).toContain(carried)
    expect(again.stderr).toContain('gate: tests (the bridge files that are never carried over) ok')
    expect(gate('--full').stderr).not.toContain(carried)
    writeFileSync(join(r.clone, 'untracked.txt'), 'x\n')
    expect(gate().stderr).not.toContain(carried)
  })

  it('a work tree that is not exactly the commit (an untracked file the tests could read) records nothing, and says so', () => {
    const r = setup()
    stubBun(r)
    r.change(r.clone, BRIDGE)
    writeFileSync(join(r.clone, 'untracked.txt'), 'x\n')
    const p = r.gatePush()
    expect(p.code, p.err).toBe(0)
    expect(existsSync(results(r))).toBe(false)
    expect(p.err).toContain('not recorded for CI (bun-all): the work tree is not exactly the commit')
  })

  it('an earlier pass of the same commit does not outlive a later red, or a later untidy tree: the gate removes it first', () => {
    const r = setup()
    stubBun(r)
    r.change(r.clone, BRIDGE)
    const base = r.ok(r.clone, 'rev-parse', 'origin/main')
    const sha = r.ok(r.clone, 'rev-parse', 'HEAD')
    const gate = (e: Record<string, string> = {}) =>
      spawnSync('bash', ['scripts/gate.sh', '--base', base], {
        cwd: r.clone,
        env: { ...r.env, GATE_CARRY: '0', ...e }, // every run here runs the suite
        encoding: 'utf8',
      })
    expect(gate().status).toBe(0)
    expect(record(r, 'bun-all', sha)).not.toBeNull()
    expect(gate({ BUN_OUT: 'bun: red' }).status).toBe(1)
    expect(record(r, 'bun-all', sha)).toBeNull()
    expect(gate().status).toBe(0)
    expect(record(r, 'bun-all', sha)).not.toBeNull()
    writeFileSync(join(r.clone, 'untracked.txt'), 'x\n')
    expect(gate().status).toBe(0)
    expect(record(r, 'bun-all', sha)).toBeNull()
  })

  it('a file git was told to leave out of its look (assume-unchanged), or a sparse checkout, is not exactly the commit: nothing is recorded', () => {
    for (const how of ['assume-unchanged', 'skip-worktree', 'sparse']) {
      const r = setup()
      stubBun(r)
      r.change(r.clone, BRIDGE)
      if (how === 'sparse') r.ok(r.clone, 'config', 'core.sparseCheckout', 'true')
      else r.ok(r.clone, 'update-index', `--${how}`, 'apps/web/src/a.ts')
      const p = r.gatePush()
      expect(p.code, `${how}: ${p.err}`).toBe(0)
      expect(existsSync(results(r)), how).toBe(false)
      expect(p.err).toContain('not recorded for CI (bun-all): the work tree is not exactly the commit')
    }
  })

  it('a pass only by an excuse (the failing test is red on main already) is not recorded', () => {
    const r = setup()
    stubBun(r)
    r.change(r.clone, { 'apps/bridge/test/old.test.ts': "it('x', () => {})\n" })
    r.ok(r.clone, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.change(r.clone, BRIDGE)
    r.ok(r.clone, 'fetch', '-q', 'origin')
    const tip = r.ok(r.clone, 'rev-parse', 'origin/main')
    const statuses = join(r.T, 'statuses')
    mkdirSync(statuses, { recursive: true })
    writeFileSync(join(statuses, tip), 'local-ci/check\tfailure\tfailed on ci-runner\n')
    mkdirSync(join(r.T, 'cache/logs'), { recursive: true })
    const red = [
      '\ntest/old.test.ts: exit 1',
      'bun test v1.3.11',
      '(fail) old > is red [10.00ms]',
      '\n 3 pass\n 1 fail',
      '\n 40 pass\n 1 fail',
      'Ran 41 tests across 1 files. [9.00s]',
      'test-parallel: FAILED (1 of 9):',
      '- test/old.test.ts',
    ].join('\n')
    writeFileSync(join(r.T, 'cache/logs', `${tip.slice(0, 7)}-check.log`), `${red}\n`)
    const p = r.gatePush({ GATE_PUSH_TEST_STATUSES: statuses, BUN_OUT: red })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('gate: tests (the whole bridge suite) failed, EXCUSED')
    expect(existsSync(results(r))).toBe(false)
    expect(p.err).toContain('not recorded for CI (bun-all): the step passed with an excused failure')
  })
})

describe('gate.sh --push --stop-refs: a stop ref on the remote ends the push, under the lease, just before it', () => {
  /** A stop ref on origin as the real pre-push hook accepts it (scripts/fleet-stop.sh builds the same): parentless, one file
   *  `reason`, the subject equal to the reason. Pushed WITHOUT --no-verify. */
  const stopCommit = (r: ReturnType<typeof setup>, message: string) => {
    const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: r.clone,
      env: r.env,
      input: `${message}\n`,
      encoding: 'utf8',
    }).stdout.trim()
    const tree = spawnSync('git', ['mktree'], {
      cwd: r.clone,
      env: r.env,
      input: `100644 blob ${blob}\treason\n`,
      encoding: 'utf8',
    }).stdout.trim()
    return r.ok(r.clone, 'commit-tree', tree, '-m', message)
  }
  const stopAt = (r: ReturnType<typeof setup>, ref: string, message: string) => {
    r.ok(r.clone, 'push', '-q', 'origin', `${stopCommit(r, message)}:${ref}`)
  }
  const ALL = 'refs/fleet/stop/all'
  const NAMED = 'refs/fleet/stop/feature'
  const STOP_LIST = `${ALL},${NAMED}`

  it('a stop ref before the push: exit 4, "stopped by <ref> (<message>)", main unchanged, the lease let go', () => {
    const r = setup()
    const before = r.ok(r.origin, 'rev-parse', 'main')
    stopAt(r, ALL, 'hold everything: release freeze')
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush({}, ['--stop-refs', STOP_LIST])
    expect(p.code, p.err).toBe(4)
    expect(p.err).toContain('stopped by refs/fleet/stop/all (hold everything: release freeze)')
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
    expect(r.lease()).toBe('')
  })

  it('a stop that arrives while the gate runs still stops the push (the check is the last thing before it)', () => {
    const r = setup()
    const before = r.ok(r.origin, 'rev-parse', 'main')
    const c = stopCommit(r, 'stop mid-gate')
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush({ ON_TYPECHECK: `git -C '${r.clone}' push -q origin ${c}:${ALL}` }, ['--stop-refs', STOP_LIST])
    expect(p.code, p.err).toBe(4)
    expect(r.calls().filter((x) => x === TYPECHECK)).toHaveLength(1) // the gate did run: the stop came after it
    expect(p.err).toContain('stopped by refs/fleet/stop/all (stop mid-gate)')
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
    expect(r.lease()).toBe('')
  })

  it('a remote that cannot be asked for the stop refs is exit 5 (a blip: not "no stop", not a refusal of the change): nothing is pushed', () => {
    const r = setup()
    const before = r.ok(r.origin, 'rev-parse', 'main')
    // a git in front of the real one that fails only the bare `git ls-remote <remote>` the stop check makes
    // unset -f: gate.sh exports a git function (GATE_GIT) that reaches the tests; without it `command -v git` says just "git",
    // and a fake that execs "git" execs itself forever (a broker gate hung on it 2026-11-28)
    const real = spawnSync('sh', ['-c', 'unset -f git; command -v git'], { encoding: 'utf8' }).stdout.trim()
    fakeTool(
      join(r.T, 'bin'),
      'git',
      `#!/bin/sh\n[ "$1" = ls-remote ] && [ $# = 2 ] && [ -n "$STOP_READ_FAILS" ] && exit 128\nexec '${real}' "$@"\n`,
    )
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush({ STOP_READ_FAILS: '1' }, ['--stop-refs', STOP_LIST])
    expect(p.code, p.err).toBe(5)
    expect(p.err).toContain('the stop refs could not be read')
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
    expect(r.lease()).toBe('')
  })
})

describe('gate.sh --push: GATE_TEST_WRAP (only the land broker sets it) wraps the test steps and nothing else', () => {
  // GATE_TEST_WRAP is split into words on spaces (scripts/gate.sh twrap), so a wrapper script lives where no path holds a space
  const wrapDirs: string[] = []
  afterEach(() => {
    for (const d of wrapDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const wrapDir = () => {
    const d = mkdtempSync(join(spaceFreeTmp(), 'gate-wrap-'))
    wrapDirs.push(d)
    return d
  }

  it('a wrapper that refuses to run its command fails the step (a sandbox that will not start is never a pass)', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const bad = join(wrapDir(), 'bad-wrap.sh')
    writeFileSync(bad, '#!/bin/sh\nexit 71\n')
    const before = r.ok(r.origin, 'rev-parse', 'main')
    const p = r.gatePush({ GATE_TEST_WRAP: `sh ${bad}` })
    expect(p.code).not.toBe(0)
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
  })
})
