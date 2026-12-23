// apps/desktop/scripts/ci.sh stops at its first red step, but says every step it left out: one `NOT RUN: <step> (<red one> failed)`
// line each, so a report never reads as if guards-test.sh and the rest had passed. Every script it calls is a stub here.
import { spawnSync } from 'node:child_process'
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
})
