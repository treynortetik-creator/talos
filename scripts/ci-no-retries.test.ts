// gate-reads: *.ts *.tsx *.mts *.js *.mjs *.cjs *.sh *.yml *.yaml *.pl *.json
// The owner's rule: nothing is run twice to make it green. A test that fails fails, whichever job runs it (check, fast, the hostile
// nightly's loud suites, browser, desktop) and in the gate, so a flake is seen and fixed at its cause. On 2026-11-21 the hostile run's
// Vitest step retried scripts/root-install-v1-gate.test.ts after 862 s and spent another 862 s on it, holding a CI slot for two hours.
// This reads every place that can set a retry, so none comes back: Vitest, Vite and Playwright configs (every one, by name), shell
// and workflow commands, per-test options and calls in the test files, and xcodebuild. `retryFindings` is the reader; the last test
// shows it fails on each pattern (also bun --rerun-each, Playwright --repeat-each above 1 and swift test's --maximum-repetitions above 1 and --repeat-until, and xcodebuild's repeat flags). (A download's own curl --retry is not a test retry.) The tests of each command line are in
// ci-local-jobs.*.test.ts, ci-affected.test.ts and ci-local-macos-only.test.ts.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
// Not read: this file (it holds the patterns), and the flake reporters' own test, which configures a retry of its own in a scratch
// project to feed them (the reporters are idle now: nothing in CI retries)
const NOT_READ = ['scripts/ci-no-retries.test.ts', 'scripts/ci-flake-reporters.test.ts']
const tracked = () =>
  spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .stdout.split('\0')
    .filter(Boolean)
    .filter((f) => !f.startsWith('apps/nyx/')) // Nyx-owned: runs in the nyx CI job (its own npm project and CI rules)

const isComment = (l: string) => /^\s*(#|\/\/|\*|\/\*)/.test(l)
const isConfig = (f: string) => /(^|\/)(vitest|vite|playwright)[^/]*\.[cm]?[jt]s$|\.config\.[cm]?[jt]s$/.test(f)
const isTest = (f: string) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f)
const isCommandFile = (f: string) => /\.(sh|ya?ml|pl|json|cjs|mjs)$/.test(f) && !/(^|\/)(pnpm-lock|tsconfig)/.test(f)
const isScript = (f: string) => /\.[cm]?[jt]s$/.test(f) && !isTest(f) && !isConfig(f)

// The retry settings in one file's text: "path:line: text" for each.
function retryFindings(file: string, text: string): string[] {
  const out: string[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (isComment(l)) continue
    const before = out.length
    const hit = (why: string) => {
      if (out.length === before) out.push(`${file}:${i + 1}: ${why}: ${l.trim().slice(0, 120)}`)
    }
    // a config: any retry or retries key that is not the literal 0 (an environment test, a variable, a number)
    if (isConfig(file) && /\bretr(y|ies)\b/.test(l) && !/\bretr(y|ies)\s*:\s*0\s*,?\s*(\/\/.*)?$/.test(l))
      hit('a config retry')
    // a test file: a per-test option, describe.configure, vi.retry, test.retry
    if (isTest(file) && !NOT_READ.includes(file)) {
      if (/\bretr(y|ies)\s*:\s*((?!0\b)\d|process\.|Number\(|[A-Za-z_]+\s*\?)/.test(l)) hit('a per-test retry option')
      if (/\.configure\(\s*\{[^}]*\bretr/.test(l)) hit('describe.configure retries')
      if (/\bvi\.retry\b|\b(it|test|describe)\.retry\b/.test(l)) hit('vi.retry')
    }
    // a command (a shell script, a workflow, package.json, a script that builds one): a flag, unless curl's own for a download
    if ((isCommandFile(file) || isScript(file)) && !/\bcurl\b/.test(l)) {
      if (/--retry-failed|--retries\b/.test(l)) hit('a retry flag')
      if (/--retry(=|\s+)(?!0\b)\S/.test(l)) hit('a retry flag with a value other than 0')
      // bun test --rerun-each N runs every file N times; Playwright --repeat-each N runs every test N times (1 is the default)
      if (/--rerun-each\b/.test(l)) hit('bun --rerun-each')
      if (/--repeat-each(=|\s+)(?!1\b)\S/.test(l)) hit('Playwright --repeat-each above 1')
      // swift test (Swift Testing): --maximum-repetitions N repeats a test (1 is the default), --repeat-until pass|fail repeats until then
      if (/--maximum-repetitions(=|\s+)(?!1\b)\S/.test(l)) hit('swift test --maximum-repetitions above 1')
      if (/--repeat-until\b/.test(l)) hit('swift test --repeat-until')
    }
    // xcodebuild reruns a failed test by itself
    if (
      !isTest(file) &&
      /-retry-tests-on-failure|-test-repetition-mode|-run-tests-until-failure|-test-repetition-relaunch-enabled/.test(l)
    )
      hit('an xcodebuild retry')
    if (!isTest(file) && /-test-iterations(=|\s+)(?!1\b)\S/.test(l)) hit('xcodebuild -test-iterations above 1')
  }
  return out
}

describe('no retries anywhere', () => {
  it('no tracked file sets a retry: configs, commands, per-test options, xcodebuild', () => {
    const found: string[] = []
    const files = tracked().filter(
      (f) => isConfig(f) || isTest(f) || isCommandFile(f) || isScript(f) || /\.swift$/.test(f),
    )
    expect(files.length).toBeGreaterThan(500)
    for (const f of files) {
      let text: string
      try {
        text = readFileSync(join(root, f), 'utf8')
      } catch {
        continue // deleted in the working tree
      }
      found.push(...retryFindings(f, text))
    }
    expect(found).toEqual([])
  })
})
