// G2: the python3 and git the bridge may run. On a Mac without the command line tools /usr/bin/python3 and /usr/bin/git are
// stubs that open an install dialog when run, so a candidate is only looked at, never run. The stub here is a script that
// leaves a mark when it runs; every test asserts the mark is absent.
import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { appPythonLaunch, gitWord, hasRealGit, isShim, realGit, talosPython } from '../src/talos-python.ts'
import { tempHome } from './helpers.ts'

function exe(path: string, body = '#!/bin/sh\nexit 0\n') {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

/** A fake machine: `stub` is the shim path (TALOS_TEST_SHIM_*), a `ran` mark shows if anything ran it. */
function machine(xcode: 'fails' | 'ok') {
  const root = realpathSync(tempHome('talos-noclt-'))
  const ran = join(root, 'stub-ran')
  const stubDir = join(root, 'usr-bin')
  const bin = join(root, 'bin')
  exe(join(stubDir, 'python3'), `#!/bin/sh\ntouch ${ran}\n`)
  exe(join(stubDir, 'git'), `#!/bin/sh\ntouch ${ran}\n`)
  exe(join(bin, 'xcode-select'), `#!/bin/sh\nexit ${xcode === 'ok' ? 0 : 2}\n`)
  const env = {
    PATH: `${stubDir}:${bin}`,
    TALOS_TEST_SHIM_PYTHON: join(stubDir, 'python3'),
    TALOS_TEST_SHIM_GIT: join(stubDir, 'git'),
  }
  return { root, ran, stubDir, bin, env }
}

describe('talosPython / realGit on a Mac with no command line tools', () => {
  test('the stub is no python and no git, and is never run', () => {
    const m = machine('fails')
    expect(isShim(join(m.stubDir, 'python3'), m.env, 'darwin')).toBe(true)
    expect(talosPython(m.env, 'darwin')).toBeUndefined()
    const named = join(m.bin, 'xcode-select') // any program: TALOS_PYTHON wins
    expect(talosPython({ ...m.env, TALOS_PYTHON: named }, 'darwin')).toBe(named)
    expect(realGit(m.env, 'darwin')).toBeUndefined()
    expect(hasRealGit(m.env, 'darwin')).toBe(false)
    expect(gitWord(m.env, 'darwin')).toBe('/var/empty/git')
    expect(existsSync(m.ran)).toBe(false)
  })
  test('with the tools installed the stub path is the real thing', () => {
    const m = machine('ok')
    expect(talosPython(m.env, 'darwin')).toBe(join(m.stubDir, 'python3'))
    expect(gitWord(m.env, 'darwin')).toBe('git')
  })
})

describe('appPythonLaunch', () => {
  const root = realpathSync(tempHome('talos-noclt-'))
  const python = join(root, 'app home', 'python3.12')
  const script = join(root, 'chronos')
  const other = join(root, 'fake-chronos')
  exe(python)
  exe(script, '#!/usr/bin/env python3\nprint()\n')
  exe(other)
  const env = { PATH: '/x' }

  test("an env-python3 script is run by the app's python itself, and told which one", () => {
    expect(appPythonLaunch(script, ['api', 'due'], env, { TALOS_PYTHON: python })).toEqual({
      cmd: python,
      args: [script, 'api', 'due'],
      env: { PATH: '/x', TALOS_PYTHON: python },
    })
  })
})
