// D54, part 2b of the wrapper tests (split from install-path.test.ts, then in three so a loaded machine stays far from the runner's 300 s
// per-file limit): one wrapper per user, second half. Runs the real script with a throwaway HOME, so nothing on the machine is touched.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { tempHome } from './helpers.ts'
import { fakeBunDir, install, REAL_UID } from './install-user-kit.ts'

// every test here runs the real install.sh (bash, bun, id, a few forks): the runner's 20 s default only catches a hang,
// and on a loaded machine one install alone can pass it, so the default scales with the machine like the other real-process tests
setDefaultTimeout(t(60_000))

describe('install.sh wrapper: one wrapper per user (2)', () => {
  test('an existing wrapper pinned to another user is left alone with a warning, even when its home matches', () => {
    const bin = fakeBunDir()
    const path = `${bin}:/usr/bin:/bin`
    const home = tempHome()
    expect(install({ home, path, fakeUid: 7001 }).code).toBe(0)
    const before = readFileSync(join(bin, 'talos-app'), 'utf8')
    const r = install({ home, path, fakeUid: 7002 })
    expect(r.code).toBe(0)
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toBe(before)
    expect(r.err).toContain("another user's")
    expect(r.out).toContain('--replace-wrapper')
    const forced = install({ home, path, fakeUid: 7002, args: ['--replace-wrapper'] })
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toContain('TALOS_APP_OWNER_UID=7002')
    expect(forced.code).toBe(0)
  })

  test('an older wrapper of ours with no user pin is rewritten with the pin when it is the target and the same install', () => {
    const bin = fakeBunDir()
    const path = `${bin}:/usr/bin:/bin`
    const home = tempHome()
    expect(install({ home, path }).code).toBe(0)
    const w = join(bin, 'talos-app')
    writeFileSync(w, readFileSync(w, 'utf8').replace(/^TALOS_APP_OWNER_UID=[\s\S]*?^unset TALOS_APP_HOP\n/m, ''))
    expect(readFileSync(w, 'utf8')).not.toContain('OWNER_UID')
    expect(install({ home, path }).code).toBe(0)
    expect(readFileSync(w, 'utf8')).toContain(`TALOS_APP_OWNER_UID=${REAL_UID}`)
  })

  test('a talos-app earlier on PATH shadows the new one: said plainly with the fix, and that file is left untouched', () => {
    const bun = fakeBunDir()
    const home = tempHome()
    const mine = join(home, '.local', 'bin')
    mkdirSync(mine, { recursive: true })
    const wide = tempHome('talos-machinewide-')
    const oldWrapper = '#!/bin/sh\n# talos-app-wrapper (written by apps/bridge/scripts/install.sh)\necho old\n'
    writeFileSync(join(wide, 'talos-app'), oldWrapper)
    chmodSync(join(wide, 'talos-app'), 0o555) // read-only, so the repair of older wrappers leaves it as it is
    const r = install({ home, path: `${wide}:${mine}:${bun}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    expect(r.out).toContain(`put a talos-app command at ${join(mine, 'talos-app')}`)
    expect(r.out).toContain(`a new terminal will run ${join(wide, 'talos-app')}`)
    expect(r.out).toContain('not the one just written')
    expect(r.out).toContain('older install') // it is one of ours from before
    expect(r.out).toContain(`export PATH="${mine}:$PATH"`) // the fix
    expect(r.out).toContain('--bin-dir')
    expect(readFileSync(join(wide, 'talos-app'), 'utf8')).toBe(oldWrapper)
  })

  test('a shadowing talos-app that is not ours is named too (and not called an older install)', () => {
    const bun = fakeBunDir()
    const home = tempHome()
    const wide = tempHome('talos-machinewide-')
    writeFileSync(join(wide, 'talos-app'), '#!/bin/sh\necho mine\n')
    chmodSync(join(wide, 'talos-app'), 0o755)
    const r = install({ home, path: `${wide}:${bun}:/usr/bin:/bin`, autoPick: true })
    expect(r.out).toContain(`a new terminal will run ${join(wide, 'talos-app')}`)
    expect(r.out).not.toContain('older install')
    expect(readFileSync(join(wide, 'talos-app'), 'utf8')).toBe('#!/bin/sh\necho mine\n')
  })

  test('no shadow note when the first talos-app on PATH is the file just written', () => {
    const bin = fakeBunDir()
    const r = install({ home: tempHome(), path: `${bin}:/usr/bin:/bin` })
    expect(r.out).not.toContain('a new terminal will run')
  })
})
