// D54, part 2a of the wrapper tests (split from install-path.test.ts, then in three so a loaded machine stays far from the runner's 300 s
// per-file limit): one wrapper per user, first half. Runs the real script with a throwaway HOME, so nothing on the machine is touched.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { tempHome } from './helpers.ts'
import { fakeBunDir, install, REAL_UID, runAs } from './install-user-kit.ts'

// every test here runs the real install.sh (bash, bun, id, a few forks): the runner's 20 s default only catches a hang,
// and on a loaded machine one install alone can pass it, so the default scales with the machine like the other real-process tests
setDefaultTimeout(t(60_000))

describe('install.sh wrapper: one wrapper per user', () => {
  test('the default never writes next to a bun that lives outside $HOME (a machine-wide folder)', () => {
    const bin = fakeBunDir() // stands in for /opt/homebrew/bin: on PATH, writable, not inside HOME
    const home = tempHome()
    const r = install({ home, path: `${bin}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    expect(existsSync(join(bin, 'talos-app'))).toBe(false)
    expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(true)
    expect(r.out).toContain(`${join(home, '.local', 'bin')} is not on your PATH`)
  })

  test("bun's own folder is used when it is inside $HOME and on PATH", () => {
    const home = tempHome()
    const mine = join(home, 'tools', 'bin')
    mkdirSync(mine, { recursive: true })
    writeFileSync(join(mine, 'bun'), `#!/bin/sh\nexec ${process.execPath} "$@"\n`)
    chmodSync(join(mine, 'bun'), 0o755)
    const r = install({ home, path: `${mine}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    expect(existsSync(join(mine, 'talos-app'))).toBe(true)
    expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(false)
  })

  test('a bun folder only shares HOME as a name prefix is not inside HOME', () => {
    const base = tempHome()
    const home = join(base, 'alex')
    const sibling = join(base, 'alex2', 'bin') // "<home>2/bin" starts with the text of HOME but is another folder
    mkdirSync(home, { recursive: true })
    mkdirSync(sibling, { recursive: true })
    writeFileSync(join(sibling, 'bun'), `#!/bin/sh\nexec ${process.execPath} "$@"\n`)
    chmodSync(join(sibling, 'bun'), 0o755)
    const r = install({ home, path: `${sibling}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    expect(existsSync(join(sibling, 'talos-app'))).toBe(false)
    expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(true)
  })

  test('--dry-run with the default writes nothing, not even ~/.local/bin, and names the per-user folder', () => {
    const bin = fakeBunDir()
    const home = tempHome()
    const r = install({ home, path: `${bin}:/usr/bin:/bin`, autoPick: true, dryRun: true })
    expect(r.code).toBe(0)
    expect(r.out).toContain(`would put a talos-app command in ${join(home, '.local', 'bin')}/talos-app`)
    expect(existsSync(join(home, '.local'))).toBe(false)
    expect(existsSync(join(bin, 'talos-app'))).toBe(false)
  })

  test('the wrapper records the installing user id', () => {
    const bin = fakeBunDir()
    const r = install({ home: tempHome(), path: `${bin}:/usr/bin:/bin`, fakeUid: 777 })
    expect(r.code).toBe(0)
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toContain('TALOS_APP_OWNER_UID=777')
  })

  test('run by another user with no wrapper of their own: it does not run this clone, says so, exits non-zero', () => {
    const bin = fakeBunDir()
    const owner = tempHome()
    expect(install({ home: owner, path: `${bin}:/usr/bin:/bin` }).code).toBe(0)
    const other = tempHome('talos-otheruser-')
    const r = runAs(join(bin, 'talos-app'), REAL_UID + 1, other)
    expect(r.code).not.toBe(0)
    expect(r.out).not.toContain('start [--agent-dir <dir>]') // the CLI did not run
    expect(r.err).toContain("belongs to another user's Talos")
    expect(r.err).toContain('install.sh')
    expect(r.err.trim().split('\n').length).toBe(1) // one plain line
    expect(existsSync(join(other, '.config'))).toBe(false) // nothing was created in their home either
  })

  test("run by another user: it hands over to that user's own wrapper in ~/.local/bin (and ~/.bun/bin), paths with spaces and quotes", () => {
    const bin = fakeBunDir()
    expect(install({ home: tempHome(), path: `${bin}:/usr/bin:/bin` }).code).toBe(0)
    for (const sub of ['.local', '.bun']) {
      const other = tempHome(`talos-o'brien ${sub} `)
      const dir = join(other, sub, 'bin')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'talos-app'),
        '#!/bin/sh\n# talos-app-wrapper (written by apps/bridge/scripts/install.sh)\necho "second user: $*"\n',
      )
      chmodSync(join(dir, 'talos-app'), 0o755)
      const r = runAs(join(bin, 'talos-app'), REAL_UID + 1, other, ['status', 'a b'])
      expect(r.err).toBe('')
      expect(r.out.trim()).toBe('second user: status a b')
      expect(r.code).toBe(0)
    }
  })

  test("another user's ~/.local/bin/talos-app that this script did not write is never run", () => {
    const bin = fakeBunDir()
    expect(install({ home: tempHome(), path: `${bin}:/usr/bin:/bin` }).code).toBe(0)
    const other = tempHome('talos-otheruser-')
    mkdirSync(join(other, '.local', 'bin'), { recursive: true })
    writeFileSync(join(other, '.local', 'bin', 'talos-app'), '#!/bin/sh\necho foreign-ran\n')
    chmodSync(join(other, '.local', 'bin', 'talos-app'), 0o755)
    const r = runAs(join(bin, 'talos-app'), REAL_UID + 1, other)
    expect(r.out).not.toContain('foreign-ran')
    expect(r.code).not.toBe(0)
    expect(r.err).toContain("belongs to another user's Talos")
  })

  test('the same file found as "their" wrapper is not exec-ed (a wrapper in ~/.local/bin run by a user id that is not its owner)', () => {
    // two accounts that share one HOME (or a symlink): the wrapper would exec itself forever
    const home = tempHome()
    const dir = join(home, '.local', 'bin')
    const bun = fakeBunDir()
    mkdirSync(dir, { recursive: true })
    expect(install({ home, path: `${dir}:${bun}:/usr/bin:/bin`, autoPick: true }).code).toBe(0)
    const r = runAs(join(dir, 'talos-app'), REAL_UID + 1, home)
    expect(r.code).not.toBe(0) // returned at all: no loop (the spawn has a 20 s limit)
    expect(r.err).toContain("belongs to another user's Talos")
  })

  test('two wrappers in one home, both pinned to another user, do not exec each other round and round', () => {
    const bun = fakeBunDir()
    const home = tempHome('talos-usery-')
    const dirA = join(home, '.local', 'bin')
    const dirB = join(home, '.bun', 'bin')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    // both pinned to user 7001 (stale copies of someone else's wrapper); user 7002 types either one
    for (const d of [dirA, dirB])
      expect(install({ home, path: `${d}:${bun}:/usr/bin:/bin`, autoPick: true, fakeUid: 7001 }).code).toBe(0)
    for (const d of [dirA, dirB]) {
      const r = runAs(join(d, 'talos-app'), 7002, home) // A hands to B, B would hand back to A: the hop mark stops it
      expect(r.code).not.toBe(0)
      expect(r.err).toContain("belongs to another user's Talos")
    }
  })

  test('the owner still runs their own wrapper (the pin does not lock the owner out)', () => {
    const bin = fakeBunDir()
    expect(install({ home: tempHome(), path: `${bin}:/usr/bin:/bin`, fakeUid: 4242 }).code).toBe(0)
    const r = runAs(join(bin, 'talos-app'), 4242, tempHome(), ['help'], `${bin}:`)
    expect(r.code).toBe(0)
    expect(r.out).toContain('start [--agent-dir <dir>]')
  })
})
