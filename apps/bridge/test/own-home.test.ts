// The home guard reads the user database, never $HOME: under Bun, os.userInfo().homedir follows the HOME a process was started
// with (home-guard review R1-1). So the check runs in a child started with a pretend HOME, the way a test or session would run it.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { passwdHome } from '../src/own-home.ts'

const OWN_HOME = join(import.meta.dir, '..', 'src', 'own-home.ts')
/** notOwnHome and passwdHome as a process started with HOME=home sees them. */
function underHome(home: string, arg: string) {
  const code = `const m = await import(${JSON.stringify(OWN_HOME)}); console.log(JSON.stringify({ passwd: m.passwdHome(), refused: m.notOwnHome(${JSON.stringify(arg)}) }))`
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env: { ...process.env, HOME: home } })
  expect(r.status, r.stderr).toBe(0)
  return JSON.parse(r.stdout.trim()) as { passwd: string; refused: boolean }
}

describe('notOwnHome with no home given to compare', () => {
  test('a process started with a pretend HOME still finds the passwd home, and refuses the pretend one', () => {
    const real = passwdHome() ?? ''
    expect(real).not.toBe('')
    const pretend = mkdtempSync(join(tmpdir(), 'own-home-'))
    const seen = underHome(pretend, pretend)
    expect(seen.passwd).toBe(real)
    expect(seen.refused).toBe(true)
  })
  test('the control: the real home is not refused, even from a pretend HOME', () => {
    const real = passwdHome() ?? ''
    expect(underHome(mkdtempSync(join(tmpdir(), 'own-home-')), real).refused).toBe(false)
  })
})
