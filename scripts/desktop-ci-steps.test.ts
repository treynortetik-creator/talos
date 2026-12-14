// apps/desktop/scripts/ci.sh stops at its first red step, but says every step it left out: one `NOT RUN: <step> (<red one> failed)`
// line each, so a report never reads as if guards-test.sh and the rest had passed. Every script it calls is a stub here.
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** ci.sh in a scratch desktop folder, every script it names a stub that writes its name down and fails when told to. */
function run(failing: string, extra: Record<string, string> = {}, crashing = '') {
  // extra goes into ci.sh's environment; CI_NOTRUN_FILE (a path under the scratch folder) is the file ci-local reads the lines from
  const T = mkdtempSync(join(tmpdir(), 'dcs-'))
  dirs.push(T)
  const d = join(T, 'apps/desktop/scripts')
  mkdirSync(d, { recursive: true })
  mkdirSync(join(T, 'scripts'), { recursive: true })
  cpSync(join(here, '../apps/desktop/scripts/ci.sh'), join(d, 'ci.sh'))
  chmodSync(join(d, 'ci.sh'), 0o755)
  const calls = join(T, 'calls')
  const stub = `#!/bin/sh\necho "$(basename "$0") $*" >> "${calls}"\ncase "$(basename "$0")" in ${crashing || 'none'}) echo "stub: $(basename "$0") crashed"; exit 2 ;; ${failing || 'none'}) echo "stub: $(basename "$0") is red"; exit 1 ;; esac\nexit 0\n`
  const names = readFileSync(join(d, 'ci.sh'), 'utf8').match(/scripts\/[a-z0-9-]+\.sh/g) ?? []
  for (const n of new Set(names)) {
    const p = n.startsWith('scripts/ci-swift') ? join(T, n) : join(T, 'apps/desktop', n)
    // the two wrappers run what they are given, as the real ones do: test.sh is the command a red run is about
    const wrapper = /(pty-watch|ci-swift-retry)\.sh$/.test(n)
    if (!existsSync(p)) writeFileSync(p, wrapper ? '#!/bin/sh\nexec "$@"\n' : stub, { mode: 0o755 })
  }
  const r = spawnSync('bash', [join(d, 'ci.sh'), 'out'], {
    env: { PATH: process.env.PATH ?? '', HOME: T, TALOS_CI_SLOT_RUN: '1', ...extra }, // no lock: not inside a CI job's slot otherwise
    encoding: 'utf8',
  })
  const ran = existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []
  const notRun = r.stdout.split('\n').filter((l) => l.startsWith('NOT RUN: '))
  return { r, ran, notRun, T }
}

describe('desktop ci.sh: a red step and the steps after it', () => {
  it('a green run runs every step and says none NOT RUN', () => {
    const { r, ran, notRun } = run('')
    expect(r.status, r.stderr).toBe(0)
    expect(notRun).toEqual([])
    expect(ran.some((l) => l.startsWith('guards-test.sh'))).toBe(true)
  })

  it('each step that runs prints its elapsed seconds as a [step] line, red ones with their exit code', () => {
    const { r } = run('pty-watch-test.sh')
    const lines = r.stdout.split('\n').filter((l) => l.startsWith('[step] '))
    expect(lines.every((l) => /^\[step\] \d+s exit \d+: \S/.test(l))).toBe(true)
    expect(lines.some((l) => /^\[step\] \d+s exit 0: test\.sh/.test(l))).toBe(true)
    expect(lines.some((l) => /^\[step\] \d+s exit 1: pty-watch-test\.sh$/.test(l))).toBe(true)
    expect(lines.some((l) => l.includes('guards-test.sh'))).toBe(false) // a step left out has no time
  })

  it('a red test.sh fails the job, runs nothing after it, and names each step it left out, guards-test.sh among them', () => {
    const { r, ran, notRun } = run('test.sh')
    expect(r.status).not.toBe(0)
    expect(ran.filter((l) => !l.startsWith('tests-green-stamp.sh') && !l.startsWith('test.sh'))).toEqual([])
    expect(
      notRun.some(
        (l) => l.startsWith('NOT RUN: guards-test.sh(auto-update-apply-test.sh,') && l.endsWith(' (test.sh failed)'),
      ),
    ).toBe(true)
    expect(notRun).toContain('NOT RUN: build-app.sh (test.sh failed)')
    expect(notRun).toContain('NOT RUN: relay-wait-test.sh (test.sh failed)')
    expect(notRun).not.toContain('NOT RUN: test.sh (test.sh failed)')
    expect(notRun.length).toBeGreaterThan(10)
  })

  it('a red step in the middle: the ones before it ran, the ones after are NOT RUN, and the exit is not 0', () => {
    const { r, ran, notRun } = run('build-app.sh')
    expect(r.status).not.toBe(0)
    expect(ran.some((l) => l.startsWith('starvation-tests.sh'))).toBe(true)
    expect(ran.some((l) => l.startsWith('guards-test.sh'))).toBe(false)
    expect(notRun[0]).toBe('NOT RUN: path-leak-check.sh (build-app.sh failed)')
    expect(notRun[1]).toBe('NOT RUN: test.sh(BuiltAppArt) (build-app.sh failed)')
    expect(notRun.some((l) => l.startsWith('NOT RUN: guards-test.sh(') && l.endsWith(' (build-app.sh failed)'))).toBe(
      true,
    )
    expect(notRun.some((l) => l.includes('starvation-tests.sh'))).toBe(false)
  })
  it('every NOT RUN line is also written to CI_NOTRUN_FILE, the file a report reads, when ci-local gives one', () => {
    const file = join(tmpdir(), `dcs-notrun-${process.pid}`)
    dirs.push(file)
    const { notRun } = run('test.sh', { CI_NOTRUN_FILE: file })
    expect(notRun.length).toBeGreaterThan(10)
    expect(readFileSync(file, 'utf8')).toBe(`${notRun.join('\n')}\n`)
    const none = run('test.sh') // no file asked for: only the log line
    expect(none.notRun.length).toBe(notRun.length)
  })

  it('when release-dryrun-wanted.sh --steps says skip (exit 1): only the install and release-build steps are one [skip] line each', () => {
    const { r, ran, notRun } = run('release-dryrun-wanted.sh')
    expect(r.status, r.stderr).toBe(0)
    expect(notRun).toEqual([])
    const skipped = r.stdout.split('\n').filter((l) => l.startsWith('[skip] '))
    const names = skipped.map((l) => /^\[skip\] (\S+):/.exec(l)?.[1])
    expect(names).toEqual([
      'install-lock-test.sh',
      'install-test.sh',
      'release-install-test.sh',
      'review-d6-install-test.sh',
      'bundle-tools-test.sh',
      'tmux-probe-test.sh',
      'release-dryrun.sh',
    ])
    expect(skipped.every((l) => l.includes('no release or install file changed'))).toBe(true)
    const calls = ran.map((l) => l.split(' ')[0])
    for (const n of [
      'install-lock-test.sh',
      'install-test.sh',
      'release-install-test.sh',
      'tmux-probe-test.sh',
      'release-dryrun.sh',
    ]) {
      expect(calls).not.toContain(n)
    }
    // never skipped: the guard scripts (approval click, permission hook, seal, real-host scan), a path-leak check of the release app
    expect(calls).toContain('guards-test.sh')
    expect(ran.some((l) => l.startsWith('path-leak-app-check.sh ') && l.includes('/Talos.app'))).toBe(true)
    expect(calls).toContain('build-app.sh')
    expect(calls).toContain('install-record-clone-test.sh')
  })

  it('release-dryrun-wanted.sh crashing (exit 2) is not a skip: every step runs', () => {
    const { r, ran } = run('', {}, 'release-dryrun-wanted.sh')
    expect(r.stdout).not.toContain('[skip] ')
    const calls = ran.map((l) => l.split(' ')[0])
    for (const n of ['guards-test.sh', 'install-test.sh', 'release-dryrun.sh', 'path-leak-app-check.sh'])
      expect(calls).toContain(n)
  })

  it('when it says run (exit 0) or cannot say (any other exit): every step runs', () => {
    for (const failing of ['', 'none']) {
      const { r, ran } = run(failing)
      expect(r.stdout).not.toContain('[skip] ')
      expect(ran.some((l) => l.startsWith('guards-test.sh'))).toBe(true)
    }
  })

  it('the list a desktop job that never started ci.sh names (DESKTOP_STEPS in jobs-swift.sh) is the steps ci.sh always runs, by their names', () => {
    const listed = /DESKTOP_STEPS="([^"]+)"/.exec(readFileSync(join(here, 'ci-local/jobs-swift.sh'), 'utf8'))?.[1]
    expect(listed).toBeTruthy()
    const names = [
      ...readFileSync(join(here, '../apps/desktop/scripts/ci.sh'), 'utf8').matchAll(/^step "?([^" ]+)"? /gm),
    ].map((m) => m[1])
    // test.sh is run inside the GUI-tests branch; every other unconditional step starts a line
    expect((listed as string).split(/\s+/).filter(Boolean)).toEqual([
      'test.sh',
      ...(names as string[]).filter((n) => n !== 'test.sh'),
    ])
  })
})

// The release path-leak step runs the real path-leak-app-check.sh on a tiny fake .app (macOS: it needs plutil). build-app.sh --release
// stamps TalosCheckout (the clone's path) into Info.plist on purpose, so the step must pass on that and still fail on a leak anywhere else.
// skip: plutil exists on macOS only
describe.skipIf(process.platform !== 'darwin')('desktop ci.sh path-leak step: path-leak-app-check.sh', () => {
  const check = (leakFile?: string) => {
    const T = mkdtempSync(join(tmpdir(), 'plac-'))
    dirs.push(T)
    const checkout = join(T, 'clone')
    const app = join(T, 'Talos.app')
    mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
    writeFileSync(join(app, 'Contents/MacOS/Talos'), 'clean binary\n')
    writeFileSync(
      join(app, 'Contents/Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleName</key><string>Talos</string></dict></plist>\n',
    )
    const plist = spawnSync('plutil', [
      '-replace',
      'TalosCheckout',
      '-string',
      checkout,
      join(app, 'Contents/Info.plist'),
    ])
    expect(plist.status, plist.stderr?.toString()).toBe(0)
    if (leakFile) writeFileSync(join(app, 'Contents/MacOS', leakFile), `built at ${checkout}/apps/desktop\n`)
    const run = (script: string) =>
      spawnSync('bash', [join(here, '../apps/desktop/scripts', script), app, checkout], {
        env: { PATH: process.env.PATH ?? '', HOME: T, TMPDIR: T },
        encoding: 'utf8',
      })
    return { run, T, app }
  }

  it('a stamped app (TalosCheckout set, nothing else) passes, though the bare check finds the stamp; the app itself is left alone', () => {
    const { run, app } = check()
    expect(run('path-leak-check.sh').status).toBe(1) // the bug: this is what the step would have done to every normal build
    const r = run('path-leak-app-check.sh')
    expect(r.status, r.stdout + r.stderr).toBe(0)
    const key = spawnSync('plutil', ['-extract', 'TalosCheckout', 'raw', join(app, 'Contents/Info.plist')], {
      encoding: 'utf8',
    })
    expect(key.status).toBe(0) // the stamp is still in the real app: only the copy lost it
  })

  it('a real leak in any other file fails it, and the temp copy is removed', () => {
    const { run, T } = check('Talos-extra')
    const r = run('path-leak-app-check.sh')
    expect(r.status, r.stdout + r.stderr).toBe(1)
    expect(readdirSync(T).filter((n) => n.startsWith('talos-path-leak-'))).toEqual([])
  })
})

// guards-test.sh's own sub-tests run through sub-tests-run.sh: the independent ones in parallel, the colliding one serial. Stub scripts here.
// skip: the desktop scripts are Mac scripts (sysctl, the Mac toolchain); other systems have no desktop CI lane
describe.skipIf(process.platform !== 'darwin')('desktop guards-test.sh sub-tests: sub-tests-run.sh', () => {
  const runner = join(here, '../apps/desktop/scripts/sub-tests-run.sh')
  /** A scripts folder of stubs: each prints its own `  ok` lines, appends its name to `order`, and exits what `exits` says. */
  function sub(names: string[], exits: Record<string, number> = {}, pause = 0) {
    const T = mkdtempSync(join(tmpdir(), 'sub-'))
    dirs.push(T)
    const d = join(T, 'scripts')
    mkdirSync(d)
    for (const n of names) {
      const code = exits[n] ?? 0
      const body = `#!/bin/sh\necho "start $0" >> "${T}/order"\nsleep ${pause}\necho "  ok   a"\necho "  ok   b"\n[ ${code} = 0 ] || echo "  FAIL ${n} case x"\necho "done ${n}" >> "${T}/order"\nexit ${code}\n`
      writeFileSync(join(d, n), body, { mode: 0o755 })
    }
    return { T, d }
  }
  const go = (d: string, par: string[], ser: string[], env: Record<string, string> = {}) =>
    spawnSync('bash', [runner, d, ...par, '--', ...ser], {
      env: { PATH: process.env.PATH ?? '', TMPDIR: dirname(d), ...env },
      encoding: 'utf8',
    })

  it('a green run runs every script, parallel and serial, and times each as a [step] line', () => {
    const names = ['a-test.sh', 'b-test.sh', 'c-test.sh', 'k-test.sh']
    const { T, d } = sub(names)
    const r = go(d, names.slice(0, 3), ['k-test.sh'])
    expect(r.status, r.stdout + r.stderr).toBe(0)
    const done = readFileSync(join(T, 'order'), 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('done '))
    expect(done.sort()).toEqual(names.map((n) => `done ${n}`).sort())
    for (const n of names)
      expect(r.stdout).toMatch(new RegExp(`^\\[step\\] \\d+s exit 0: guards-test\\.sh: ${n}$`, 'm'))
    expect(r.stdout).toContain('  ok   a-test.sh: 2 cases green')
    expect(readdirSync(dirname(d)).filter((n) => n.startsWith('talos-subtests-'))).toEqual([]) // its logs are gone
  })

  it('a red script in the parallel group is named, fails the run, and the others still all ran', () => {
    const names = ['a-test.sh', 'b-test.sh', 'c-test.sh', 'k-test.sh']
    const { T, d } = sub(names, { 'b-test.sh': 1 })
    const r = go(d, names.slice(0, 3), ['k-test.sh'])
    expect(r.status).toBe(1)
    expect(r.stdout).toMatch(/^\[step\] \d+s exit 1: guards-test\.sh: b-test\.sh$/m)
    expect(r.stdout).toContain('  FAIL b-test.sh is red (exit 1)')
    expect(r.stdout).toContain('  FAIL b-test.sh case x') // its own FAIL line is shown
    expect(r.stdout).not.toContain('FAIL a-test.sh')
    const done = readFileSync(join(T, 'order'), 'utf8')
    for (const n of names) expect(done).toContain(`done ${n}`) // none skipped after the red one
  })

  it('a red serial script is named and fails the run too', () => {
    const { d } = sub(['a-test.sh', 'k-test.sh'], { 'k-test.sh': 3 })
    const r = go(d, ['a-test.sh'], ['k-test.sh'])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('  FAIL k-test.sh is red (exit 3)')
    expect(r.stdout).toMatch(/^\[step\] \d+s exit 3: guards-test\.sh: k-test\.sh$/m)
  })

  it('the parallel ones overlap (bounded by TALOS_SUBTEST_JOBS) and the serial one starts only after they all end', () => {
    const par = ['a-test.sh', 'b-test.sh', 'c-test.sh', 'd-test.sh']
    const { T, d } = sub([...par, 'k-test.sh'], {}, 1)
    const r = go(d, par, ['k-test.sh'], { TALOS_SUBTEST_JOBS: '4' })
    expect(r.status, r.stdout + r.stderr).toBe(0)
    const lines = readFileSync(join(T, 'order'), 'utf8').split('\n').filter(Boolean)
    // all four parallel scripts started before the first one finished
    expect(lines.slice(0, 4).every((l) => l.startsWith('start '))).toBe(true)
    // the serial one starts after every parallel one is done, and nothing runs beside it
    const k = lines.findIndex((l) => l.startsWith('start ') && l.endsWith('k-test.sh'))
    expect(lines.slice(0, k).filter((l) => l.startsWith('done ')).length).toBe(4)
    expect(lines.slice(k)).toEqual([lines[k], 'done k-test.sh'])
  })

  it('a TERM to the runner mid-run stops every running script and its children, exits 143, and leaves no log folder', async () => {
    const { T, d } = sub(['a-test.sh', 'b-test.sh'])
    for (const n of ['a-test.sh', 'b-test.sh'])
      writeFileSync(join(d, n), `#!/bin/sh\nsleep 30 &\necho "$!" >> "${T}/pids"\nwait\n`, { mode: 0o755 })
    const p = spawn('bash', [runner, d, 'a-test.sh', 'b-test.sh', '--'], {
      env: { PATH: process.env.PATH ?? '', TMPDIR: dirname(d) },
    })
    const exited = new Promise<number | null>((res) => p.on('exit', (c) => res(c)))
    const pidsFile = join(T, 'pids')
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
    for (
      let i = 0;
      i < 100 && !(existsSync(pidsFile) && readFileSync(pidsFile, 'utf8').trim().split('\n').length >= 2);
      i++
    )
      await pause(100)
    const kids = readFileSync(pidsFile, 'utf8').trim().split('\n').map(Number)
    p.kill('SIGTERM')
    const code = await Promise.race([exited, pause(10000).then(() => 'hung')])
    const alive = kids.filter((k) => spawnSync('kill', ['-0', String(k)]).status === 0)
    for (const k of alive) spawnSync('kill', [String(k)]) // never leave one behind, whatever the result
    if (code === 'hung') p.kill('SIGKILL')
    expect(code).toBe(143)
    expect(alive).toEqual([])
    expect(readdirSync(dirname(d)).filter((n) => n.startsWith('talos-subtests-'))).toEqual([])
  })

  it('guards-test.sh section 1 runs the canary through scripts/test.sh with --filter CanaryTests, never swift test, and needs its text', () => {
    const g = readFileSync(join(here, '../apps/desktop/scripts/guards-test.sh'), 'utf8')
    const line = g.split('\n').find((l) => l.includes('TALOS_CANARY_FAIL=1')) ?? ''
    expect(line).toContain('bash scripts/test.sh --filter CanaryTests')
    expect(line).not.toMatch(/swift\s+test/)
    expect(g).toContain("grep -q 'canary: this failure is expected'")
  })

  it('guards-test.sh hands all seven sub-tests to it, biggest first', () => {
    const g = readFileSync(join(here, '../apps/desktop/scripts/guards-test.sh'), 'utf8')
    const call = g.split('\n').find((l) => l.includes('scripts/sub-tests-run.sh')) ?? ''
    const args =
      call
        .split('sub-tests-run.sh "$HERE/scripts" ')[1]
        ?.replace(/ --;.*$/, '')
        .split(' ') ?? []
    expect(args[0]).toBe('auto-update-apply-test.sh') // the biggest (141 s) goes first
    expect([...args].sort()).toEqual(
      [
        'auto-update-apply',
        'keychain-acl-check',
        'release-publish',
        'path-leak',
        'nested-code',
        'bundle-modes-check',
        'rpath-scrub',
      ]
        .map((n) => `${n}-test.sh`)
        .sort(),
    )
  })
})
