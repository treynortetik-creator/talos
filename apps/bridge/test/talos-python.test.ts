// G2: the python3 and git the bridge may run. On a Mac without the command line tools /usr/bin/python3 and /usr/bin/git are
// stubs that open an install dialog when run, so a candidate is only looked at, never run. The stub here is a script that
// leaves a mark when it runs; every test asserts the mark is absent.
import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gitDirAbove, hasRealGit, isShim, realGit, talosPython } from '../src/talos-python.ts'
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
    expect(realGit(m.env, 'darwin')).toBeUndefined()
    expect(hasRealGit(m.env, 'darwin')).toBe(false)
    expect(existsSync(m.ran)).toBe(false)
  })
  test('TALOS_PYTHON wins, the stub still never runs', () => {
    const m = machine('fails')
    const py = join(m.root, 'app', 'python3')
    exe(py)
    expect(talosPython({ ...m.env, TALOS_PYTHON: py }, 'darwin')).toBe(py)
    expect(existsSync(m.ran)).toBe(false)
  })
  test('an unusable TALOS_PYTHON falls through to the rule', () => {
    const m = machine('fails')
    expect(talosPython({ ...m.env, TALOS_PYTHON: join(m.root, 'missing') }, 'darwin')).toBeUndefined()
  })
  test('with the tools installed the stub path is the real thing', () => {
    const m = machine('ok')
    expect(talosPython(m.env, 'darwin')).toBe(join(m.stubDir, 'python3'))
    expect(hasRealGit(m.env, 'darwin')).toBe(true)
  })
  test('on Linux /usr/bin is never a stub', () => {
    const m = machine('fails')
    expect(talosPython({ PATH: m.env.PATH }, 'linux')).toBe(join(m.stubDir, 'python3'))
  })
  test('another python3 on PATH is used', () => {
    const m = machine('fails')
    const other = join(m.root, 'brew', 'python3')
    exe(other)
    expect(talosPython({ ...m.env, PATH: `${join(m.root, 'brew')}:${m.env.PATH}` }, 'darwin')).toBe(other)
  })
})

describe('gitDirAbove', () => {
  test('finds a .git folder or file above, by lstat', () => {
    const root = realpathSync(tempHome('talos-noclt-'))
    mkdirSync(join(root, 'a', 'b', 'c'), { recursive: true })
    writeFileSync(join(root, 'a', '.git'), 'gitdir: x')
    expect(gitDirAbove(join(root, 'a', 'b', 'c'))).toBe(join(root, 'a'))
    symlinkSync('/nonexistent', join(root, 'a', 'b', '.git'))
    expect(gitDirAbove(join(root, 'a', 'b', 'c'))).toBe(join(root, 'a', 'b'))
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
  test('no xcode-select on PATH counts as no tools', () => {
    const m = machine('fails')
    const env = { ...m.env, PATH: m.stubDir }
    expect(talosPython(env, 'darwin')).toBeUndefined()
    expect(hasRealGit(env, 'darwin')).toBe(false)
  })
  test('an xcode-select that cannot run is no evidence: the stub check fails open, never takes git away', () => {
    const m = machine('fails')
    exe(join(m.bin, 'xcode-select'), '#!/nonexistent/interpreter\nexit 2\n')
    expect(isShim(join(m.stubDir, 'git'), m.env, 'darwin')).toBe(false)
    expect(hasRealGit(m.env, 'darwin')).toBe(true)
  })
  test('TALOS_PYTHON must be an absolute path to a file', () => {
    const m = machine('fails')
    const py = join(m.root, 'app', 'python3')
    exe(py)
    expect(talosPython({ ...m.env, TALOS_PYTHON: 'app/python3' }, 'darwin')).toBeUndefined()
    expect(talosPython({ ...m.env, TALOS_PYTHON: join(m.root, 'app') }, 'darwin')).toBeUndefined() // a folder
    expect(talosPython({ ...m.env, TALOS_PYTHON: py }, 'darwin')).toBe(py)
  })
  test('the answer is remembered: xcode-select is asked once for one path and PATH', () => {
    const m = machine('fails')
    const asked = join(m.root, 'asked')
    exe(join(m.bin, 'xcode-select'), `#!/bin/sh\necho x >> ${asked}\nexit 2\n`)
    const p = join(m.stubDir, 'python3')
    expect(isShim(p, m.env, 'darwin')).toBe(true)
    expect(isShim(p, m.env, 'darwin')).toBe(true)
    expect(readFileSync(asked, 'utf8').trim().split('\n')).toHaveLength(1)
  })
})
