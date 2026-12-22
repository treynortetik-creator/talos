// scripts/ci-local/macos-only.sh: the list of test files that mean something only (or partly) on macOS, checked against one grep over
// every test file check runs, so no file with a darwin gate sits outside it. Its one consumer is the bridge pile dealer (jobs-check.sh,
// macos_list: a pile whose machine lacks the tool `macos` is dealt none of them). The Titan check that once ran everything else is gone.
// The list is checked against every test file check runs (vitest.config.ts's projects, the contract suite, the
// bridge's bun files), so the gate runs this file when one changes (scripts/gate.sh, guards_reading):
// gate-reads: packages/*/test/*.test.ts apps/relay/test/*.test.ts apps/mobile/test/*.test.ts apps/web/test/*.test.ts
// gate-reads: apps/web/test/*.test.tsx scripts/*.test.ts apps/bridge/test-contract/*.vitest.ts apps/bridge/*.test.*
// gate-reads: apps/bridge/*_test.* apps/bridge/*.spec.* apps/bridge/*_spec.*
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { findTestFiles } from '../apps/bridge/scripts/test-parallel.ts'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const listScript = join(here, 'ci-local', 'macos-only.sh')
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// root Vitest file and a contract file it finds, and a Vitest file it does not
const FIXTURE: Record<string, string> = {
  'apps/bridge/test/keychain.test.ts': "if (process.platform !== 'darwin') skip()\n",
  'apps/bridge/test/schedules/agent.test.ts': "spawn('launchctl', ['list'])\n",
  'apps/bridge/test/plain.test.ts': 'expect(1).toBe(1)\n',
  'apps/bridge/test/helper.ts': "export const os = 'darwin'\n",
  'apps/bridge/scripts/test-parallel.ts': '// knows --retry-failed and --shard\n',
  'apps/bridge/test-contract/mac.contract.vitest.ts': "spawn('xcrun')\n",
  'scripts/mac-x.test.ts': "it.skipIf(process.platform !== 'darwin')('y', () => {})\n",
  'scripts/plain-x.test.ts': 'expect(1).toBe(1)\n',
}
const LIST = [
  'bun apps/bridge/test/keychain.test.ts',
  'bun apps/bridge/test/schedules/agent.test.ts',
  'contract apps/bridge/test-contract/mac.contract.vitest.ts',
  'vitest scripts/mac-x.test.ts',
]

/** A folder holding the fixture's files. */
function fixtureRepo() {
  const T = mkdtempSync(join(tmpdir(), 'cimo-'))
  dirs.push(T)
  for (const [f, text] of Object.entries(FIXTURE)) {
    mkdirSync(dirname(join(T, f)), { recursive: true })
    writeFileSync(join(T, f), text)
  }
  return T
}

// What macos-only.sh greps for: a name only macOS has (a platform gate, a filesystem, a tool), or the installers' Mac branch
const MAC_RE =
  /darwin|apfs|APFS|clonefile|F_GETPATH|\/usr\/bin\/security|launchctl|xcrun|sw_vers|osascript|mdls|ditto|codesign|pbcopy|chronos: true|--with-chronos'|root-install-sched-harness|talos_copy_kit|test-install.sh|mac-list:/
// A test that drives the Mac branch of the installers with Chronos in it: a harness run with Chronos, or Chronos's own installer
const CHRONOS_INSTALL =
  /chronos: true|'--with-chronos'|root-install-sched-harness|apps\/chronos\/install\.sh|'chronos', 'install\.sh'/
// A test (or file) that runs only on macOS, or only off it: a comparison of the platform with 'darwin'
const DARWIN_GATE = /platform(\(\))?\s*[!=]==?\s*['"]darwin['"]|['"]darwin['"]\s*[!=]==?\s*(process\.|os\.)?platform/
/** Every test file check runs, "<runner> <repo-relative path>", as its runners list them: Vitest's root projects and the contract
 * suite (vitest list), and the bridge's bun files (test-parallel.ts's findTestFiles), not macos-only.sh's own folders. */
function checkFiles(): string[] {
  const vitestList = (cwd: string, ...a: string[]) =>
    execFileSync(join(root, 'node_modules/.bin/vitest'), ['list', '--filesOnly', ...a], {
      cwd,
      encoding: 'utf8',
      // TALOS_VITEST_SKIP is set by CI's vitest step to drop two files; cleared so the list is every file check can run
      env: {
        ...process.env,
        VITEST: '',
        VITEST_MODE: '',
        VITEST_POOL_ID: '',
        VITEST_WORKER_ID: '',
        NODE_ENV: '',
        TALOS_VITEST_SKIP: '',
      },
    })
      .split('\n')
      .map((l) => l.replace(/^\[[^\]]*\] /, '').trim())
      .filter((l) => /\.(ts|tsx)$/.test(l))
  const bridge = join(root, 'apps/bridge')
  return [
    ...vitestList(root).map((f) => `vitest ${f}`),
    ...vitestList(bridge, '--config', 'vitest.contract.config.ts').map((f) => `contract apps/bridge/${f}`),
    ...findTestFiles(bridge).map((f) => `bun apps/bridge/${f}`),
  ]
}

describe('the macOS-only tests: computed by one script, the same as the agreed grep over every file check runs', () => {
  let fromScript: string[] = []
  let files: string[] = []
  const text = (line: string) => readFileSync(join(root, line.slice(line.indexOf(' ') + 1)), 'utf8')
  beforeAll(() => {
    fromScript = execFileSync('bash', [listScript, root], { encoding: 'utf8' }).trim().split('\n')
    files = checkFiles()
  }, 120_000)

  it("the script's list is the grep's list, every runner's files, on this repository", () => {
    expect(files.length).toBeGreaterThan(1000)
    const want = files.filter((l) => MAC_RE.test(text(l))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    expect(want.filter((l) => l.startsWith('bun ')).length).toBeGreaterThan(10)
    expect(fromScript).toEqual(want)
  })

  it('a macOS-only test outside apps/bridge/test is in it, with its runner', () => {
    expect(fromScript).toContain('vitest scripts/root-install-v1.test.ts')
  })

  it('the guard: no file check runs has a darwin gate and is outside the list (so no test runs on neither machine)', () => {
    const gated = files.filter((l) => DARWIN_GATE.test(text(l)))
    expect(gated).toContain('vitest scripts/root-install-v1.test.ts')
    expect(gated.filter((l) => !fromScript.includes(l))).toEqual([])
  })

  it('a test that drives the installers with Chronos is in it: it passes on Linux through stubs and can break on a Mac alone', () => {
    const driving = files.filter((l) => l.startsWith('vitest scripts/') && CHRONOS_INSTALL.test(text(l)))
    for (const f of ['root-install-chronos', 'root-install-sched-fails', 'chronos-installer-codes'])
      expect(driving, f).toContain(`vitest scripts/${f}.test.ts`)
    expect(driving.filter((l) => !fromScript.includes(l))).toEqual([])
    for (const f of ['install-bughunt', 'kit-shipped-self-test', 'kit-copy-helper', 'chronos-launchd-guard'])
      expect(fromScript, f).toContain(`vitest scripts/${f}.test.ts`)
  })

  it('on the fixture: only the files that match, by runner, schedules included', () => {
    const out = execFileSync('bash', [listScript, fixtureRepo()], { encoding: 'utf8' }).trim().split('\n')
    expect(out).toEqual(LIST)
  })
})
