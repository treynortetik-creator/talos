// G2: the python3 and git the bridge may run. On a Mac without the command line tools /usr/bin/python3 and /usr/bin/git are
// stubs that open an install dialog when run, so a candidate is only looked at, never run. The stub here is a script that
// leaves a mark when it runs; every test asserts the mark is absent.
import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeProgram } from '@talos-app/testkit'
import { ChronosAdapter } from '../src/schedules/chronos-adapter.ts'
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
  test("the app's stand-in for git, first on PATH, is no git; a real one behind it is", () => {
    const m = machine('fails')
    const [standIn, real] = [join(m.root, 'agent-bin', 'git'), join(m.root, 'brew', 'git')]
    for (const p of [standIn, real]) exe(p)
    const env = { ...m.env, PATH: `${join(m.root, 'agent-bin')}:${m.env.PATH}` }
    expect([isShim(standIn, env), realGit(env), gitWord(env)]).toEqual([true, undefined, '/var/empty/git'])
    env.PATH = `${join(m.root, 'agent-bin')}:${join(m.root, 'brew')}`
    expect([isShim(standIn, env), realGit(env), gitWord(env)]).toEqual([false, real, 'git'])
  })
  test('with the tools installed the stub path is the real thing', () => {
    const m = machine('ok')
    expect(talosPython(m.env, 'darwin')).toBe(join(m.stubDir, 'python3'))
    expect(gitWord(m.env, 'darwin')).toBe('git')
  })
})

describe('the stub is the stub by file, and a Mac with no xcode-select has no tools', () => {
  test('a link to the stub and a doubled slash are the stub', () => {
    const m = machine('fails')
    const link = join(m.root, 'local', 'python3')
    mkdirSync(join(link, '..'), { recursive: true })
    symlinkSync(join(m.stubDir, 'python3'), link)
    expect(isShim(link, m.env, 'darwin')).toBe(true)
    expect(isShim(`${m.stubDir}//python3`, m.env, 'darwin')).toBe(true)
    expect(talosPython({ ...m.env, PATH: join(m.root, 'local') }, 'darwin')).toBeUndefined()
    expect(existsSync(m.ran)).toBe(false)
  })
  test('an xcode-select that cannot run is no evidence: the stub check fails open, never takes git away', () => {
    const m = machine('fails')
    exe(join(m.bin, 'xcode-select'), '#!/nonexistent/interpreter\nexit 2\n')
    expect(isShim(join(m.stubDir, 'git'), m.env, 'darwin')).toBe(false)
    expect(hasRealGit(m.env, 'darwin')).toBe(true)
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

  test('the Chronos adapter starts it that way', async () => {
    const stand = join(root, 'stand-in-python')
    fakeProgram(stand, '#!/bin/sh\nprintf \'{"ran":"%s","python":"%s"}\' "$1" "$TALOS_PYTHON"\n')
    const adapter = new ChronosAdapter({ bin: script, timeoutMs: 5000, inherit: { TALOS_PYTHON: stand } })
    expect(await adapter.raw(['version'])).toEqual({ ran: script, python: stand })
  })

  test('anything else is started as given: no app python, another kind of program, a python that is not there', () => {
    const asGiven = (bin: string) => ({ cmd: bin, args: ['api'], env })
    expect(appPythonLaunch(script, ['api'], env, {})).toEqual(asGiven(script))
    expect(appPythonLaunch(other, ['api'], env, { TALOS_PYTHON: python })).toEqual(asGiven(other))
    expect(appPythonLaunch(join(root, 'none'), ['api'], env, { TALOS_PYTHON: python })).toEqual(
      asGiven(join(root, 'none')),
    )
    expect(appPythonLaunch(script, ['api'], env, { TALOS_PYTHON: join(root, 'gone') })).toEqual(asGiven(script))
    expect(appPythonLaunch(script, ['api'], env, { TALOS_PYTHON: 'python3.12' })).toEqual(asGiven(script))
  })
})
