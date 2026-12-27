// A test run never uses the person's own folders or programs. The runner's setup says where the run keeps its things (test/preload.ts,
// vitest.run-tmp.ts, isolatedBridgeEnv). A test file without that setup is refused a place nobody named: on 2026-12-26 tests started
// from another folder had no preload, and a test bridge could have taken the inboxes of real threads for left-overs. NODE_ENV=test alone is no
// test run: other people's projects and shells set it too, and Talos works there as everywhere.
import { realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { passwdHome } from './own-home.ts'

const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

const marked = () =>
  process.env.TALOS_TEST_SANDBOX || process.env.TALOS_TEST_ROOT || process.env.TALOS_TEST_RUN || undefined

/** Is this a test run: a test file, or a program one started with the run's setup? */
export const inTestRun = (): boolean => process.env.NODE_ENV === 'test' && (marked() !== undefined || isTestFile())

/** The folder this test run keeps its things in; undefined outside a test run. Throws only in a test file that has no setup. */
function testBox(what: string): string | undefined {
  if (!inTestRun()) return undefined
  const box = marked()
  if (!box)
    throw new Error(
      `This test run (NODE_ENV=test) has no test setup, so it would use your real ${what}. Start it in apps/bridge or in the repo's main folder.`,
    )
  return box
}

/** Is this process itself a test file? Never true for the shipped program, whatever its environment says. */
const isTestFile = (): boolean => typeof Bun !== 'undefined' && /\.test\.tsx?$/.test(Bun.main)

let account: string | undefined

/** `home`, for a place under it that nobody named. In a test run the account's own home becomes a made-up one. */
export function homeFor(what: string, home: string = homedir()): string {
  const box = testBox(what)
  if (box === undefined || resolve(home) !== resolve(homedir())) return home
  account ??= real(passwdHome() ?? home)
  return real(home) === account ? join(box, 'home') : home
}

/** May this program run here? In a test run only one the test made, in a temporary folder: never the person's Claude, Codex or launchctl. */
export function mayRun(program: string): boolean {
  const box = testBox('programs')
  if (box === undefined) return true
  // by its folder: a test's own folder may hold a link to a program
  const dir = real(dirname(program)) + sep
  return [box, tmpdir(), '/tmp'].some((d) => dir.startsWith(real(d) + sep))
}
