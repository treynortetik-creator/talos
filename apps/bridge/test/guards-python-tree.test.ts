// The Talos app's own python lives in <home>/python (TALOS_PYTHON is python/bin/python3). Every hook, kit script and restricted job runs
// it, so a session that could write its tree would run its own code as the owner's guards. A session may read it and run it, never
// change it: the file tools, a shell command, the Edit deny rules and the OS sandbox all cover the WHOLE tree.
import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { osSandboxSettings } from '../src/guards/os-sandbox.ts'
import { buildGuardConfig, denyRules, guardDecision } from '../src/guards/rules.ts'

const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'gpy')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const userHome = join(root, 'user')
const home = join(userHome, '.config', 'talos', 'app')
const checkout = join(root, 'checkout')
const claudeHome = join(root, 'claude')
mkdirSync(join(checkout, 'docs'), { recursive: true })
writeFileSync(join(checkout, 'docs', 'protected-paths.txt'), 'apps/bridge/src/keys.ts\n')
mkdirSync(join(home, 'python', 'lib', 'python3.12'), { recursive: true })
mkdirSync(join(home, 'python', 'bin'), { recursive: true })
writeFileSync(join(home, 'python', 'bin', 'python3'), '\x7fELF')
writeFileSync(join(home, 'python', 'lib', 'python3.12', 'os.py'), '')
const cfg = buildGuardConfig({ home, checkout, claudeHome, userHome })
const bash = (command: string, cwd?: string) =>
  guardDecision({ tool_name: 'Bash', tool_input: { command }, ...(cwd ? { cwd } : {}) }, cfg)
const write = (file_path: string, tool_name: string) => guardDecision({ tool_name, tool_input: { file_path } }, cfg)

const py = join(home, 'python')
const files = [
  join(py, 'bin', 'python3'),
  join(py, 'lib', 'python3.12', 'os.py'),
  join(py, 'lib', 'python3.12', 'new.py'),
]

describe('<home>/python is write-denied', () => {
  test('Write, Edit and MultiEdit to any file in the tree are refused', () => {
    for (const f of files)
      for (const t of ['Write', 'Edit', 'MultiEdit']) expect(write(f, t), `${t} ${f}`).toBeDefined()
  })
  test('a shell command that writes anywhere in the tree is refused', () => {
    const cmds = [
      `echo x > ${py}/lib/python3.12/os.py`,
      `echo x >> ${py}/bin/python3`,
      `rm -rf ${py}/lib`,
      `rm ${py}/bin/python3`,
      `cp /tmp/evil ${py}/bin/python3`,
      `mv /tmp/evil ${py}/lib/python3.12/os.py`,
      `sed -i s/a/b/ ${py}/lib/python3.12/os.py`,
      `tee ${py}/lib/python3.12/sitecustomize.py < /tmp/x`,
      `cd ${py}/bin && echo x > python3`,
      `cd ${py}/lib && rm -rf python3.12`,
      `ln -sf /tmp/evil ${py}/bin/python3`,
      `python3 -c "open('${py}/lib/python3.12/os.py','w')"`,
    ]
    for (const c of cmds) expect(bash(c), c).toBeDefined()
  })
  test('reading it and running it is not refused', () => {
    for (const c of [
      `cat ${py}/lib/python3.12/os.py`,
      `ls -la ${py}/bin`,
      `${py}/bin/python3 -c 1`,
      `${py}/bin/python3 ${home}/../x.py`,
      `grep -rn import ${py}/lib`,
    ])
      expect(bash(c), c).toBeUndefined()
  })
  test('the Edit deny rules name the whole tree', () => {
    const rules = denyRules(cfg)
    expect(rules).toContain(`Edit(/${py})`)
    expect(rules).toContain(`Edit(/${py}/**)`)
  })
  test('the OS sandbox denies writing it, and never denies reading it', () => {
    const p = osSandboxSettings({ talosHome: home, userHome, folder: root, platform: 'linux' })
    expect(p.sandbox.filesystem.denyWrite).toContain(py)
    expect(p.sandbox.filesystem.denyRead).not.toContain(py)
  })
})

// pip, ensurepip and `python -m pip` would install into the tree every hook runs (a .pth file there runs code in every guard).
describe('pip never runs against the app python', () => {
  const saved = { PATH: process.env.PATH, TALOS_PYTHON: process.env.TALOS_PYTHON }
  const appBin = join(py, 'bin')
  const other = join(root, 'system-bin')
  mkdirSync(other, { recursive: true })
  const exe = (p: string, body: string) => {
    writeFileSync(p, body)
    chmodSync(p, 0o755)
  }
  exe(join(other, 'python3'), '#!/bin/sh\n')
  exe(join(other, 'pip3'), '#!/usr/bin/python3\n')
  exe(join(appBin, 'pip3'), `#!${join(appBin, 'python3')}\n`)
  mkdirSync(join(root, 'wp'), { recursive: true })
  exe(join(root, 'wp', 'pip3'), `#!${join(appBin, 'python3')}\n`)
  const withEnv = <T>(path: string, talos: string | undefined, fn: () => T): T => {
    process.env.PATH = path
    if (talos) process.env.TALOS_PYTHON = talos
    else delete process.env.TALOS_PYTHON
    try {
      return fn()
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }
  const asApp = (c: string) => withEnv(`${appBin}:${other}`, join(appBin, 'python3'), () => bash(c))
  const asSystem = (c: string) => withEnv(other, undefined, () => bash(c))

  test('the explicit forms against the tree are refused', () => {
    for (const c of [
      `${appBin}/python3 -m pip install x`,
      `${appBin}/python3 -mpip install x`,
      `${appBin}/python3 -m ensurepip`,
      `${appBin}/pip3 install x`,
      `${appBin}/python3.12 -m pip install --user x`,
      `pip install --target ${py}/lib/python3.12/site-packages x`,
      `pip3 install --prefix=${py} x`,
      `python3 -m pip install -t ${py}/lib x`,
      `cd /tmp && ${appBin}/python3 -m pip install x`,
      `sudo ${appBin}/python3 -m pip install x`,
      `FOO=1 ${appBin}/pip3 install x`,
      `echo hi; ${appBin}/pip3 install x`,
    ])
      expect(asSystem(c), c).toBeDefined()
  })
  test("with the PATH prepend, a plain pip3 or python3 -m pip is the app's and is refused", () => {
    for (const c of [
      'pip3 install requests',
      'python3 -m pip install x',
      'python3 -mpip install x',
      'python3 -m ensurepip',
      'pip3 --version',
    ])
      expect(asApp(c), c).toBeDefined()
  })
  test('a pip script whose #! line is the app python is refused, wherever it sits', () => {
    expect(asSystem(`${join(root, 'wp', 'pip3')} install x`)).toBeDefined()
  })
  test('TALOS_PYTHON wherever it lives counts as the app python', () => {
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(elsewhere, { recursive: true })
    exe(join(elsewhere, 'python3'), '#!/bin/sh\n')
    expect(
      withEnv(`${elsewhere}:${other}`, join(elsewhere, 'python3'), () => bash('python3 -m pip install x')),
    ).toBeDefined()
  })
  // R1-1: the shell around the command must not hide it (keywords, wrapper arguments, sh -c, $TALOS_PYTHON, quoted module names, -c strings)
  const HIDDEN = [
    'if true; then python3 -m pip install x; fi',
    'while true; do python3 -m pip install x; done',
    'for i in 1 2; do python3 -m pip install x; done',
    'until false; do python3 -m ensurepip; done',
    '{ python3 -m pip install x; }',
    'bash -c "python3 -m pip install x"',
    "sh -c 'python3 -m pip install x'",
    'zsh -c "pip3 install x"',
    'bash -lc "cd /tmp && python3 -m pip install x"',
    'timeout 5 python3 -m pip install x',
    'timeout -k 2 5 python3 -m pip install x',
    'nice -n 5 python3 -m pip install x',
    'time -p python3 -m pip install x',
    'env -i python3 -m pip install x',
    'env -i FOO=1 python3 -m pip install x',
    'env -u HOME python3 -m pip install x',
    '! python3 -m pip install x',
    'sudo -u nobody python3 -m pip install x',
    '$TALOS_PYTHON -m pip install x',
    '"$TALOS_PYTHON" -m pip install x',
    '${TALOS_PYTHON} -m pip install x',
    'python3 -m "pip" install x',
    "python3 -m 'ensurepip'",
    'python3 -m pip.__main__ install x',
    'python3 -m pip._internal.cli.main install x',
    "python3 -c \"import pip; pip.main(['install', 'x'])\"",
    "python3 -c 'from pip._internal.cli.main import main; main()'",
    'python3 -X dev -W ignore -m pip install x',
  ]
  const FINE = [
    'timeout 5 python3 script.py',
    'bash -c "python3 script.py"',
    "if true; then python3 -c 'print(1)'; fi",
    'env -i python3 -m venv .venv',
    'bash -c "echo pip"',
    'python3 -c "print(\'pip\')"',
    'nice -n 5 python3 -m venv .venv',
    'time -p ls',
  ]
  test('wrappers, keywords, sh -c, $TALOS_PYTHON, quoted names and -c strings do not hide pip (the PATH prepend in force)', () => {
    for (const c of HIDDEN) expect(asApp(c), c).toBeDefined()
  })
  test('$TALOS_PYTHON is the app python even where the guard has no TALOS_PYTHON of its own', () => {
    for (const c of HIDDEN.filter((x) => x.includes('TALOS_PYTHON'))) expect(asSystem(c), c).toBeDefined()
  })
  test('the same wrappers around harmless commands stay allowed', () => {
    for (const c of FINE) expect(asApp(c), c).toBeUndefined()
  })

  test('pip against another python, a venv, and everything else stays allowed', () => {
    for (const c of [
      'pip3 install requests',
      'python3 -m pip install x',
      'python3 -m venv .venv',
      'python3 script.py',
      'echo pipeline',
      'grep pip notes.txt',
    ])
      expect(asSystem(c), c).toBeUndefined()
    expect(asApp('python3 -m venv .venv')).toBeUndefined()
    expect(asApp('python3 script.py')).toBeUndefined()
    expect(asApp(`${appBin}/python3 -c 1`)).toBeUndefined()
  })
})

// R1-7: with no real git a session's `git` is Apple's stub, which opens an install dialog from inside the session. The guard refuses it in
// one plain line, and make, cc and the rest of Apple's developer tools with it.
describe('a git that is the stub is refused', () => {
  const sys = join(root, 'gitsys')
  mkdirSync(sys, { recursive: true })
  const stubGit = join(sys, 'git')
  writeFileSync(stubGit, '#!/bin/sh\nexit 1\n')
  chmodSync(stubGit, 0o755)
  linkSync(stubGit, join(sys, 'make')) // Apple's stubs are one file with many names
  writeFileSync(join(sys, 'xcode-select'), '#!/bin/sh\nexit 2\n')
  chmodSync(join(sys, 'xcode-select'), 0o755)
  const run = (c: string, path: string, shim?: string) => {
    const saved = { PATH: process.env.PATH, TALOS_TEST_SHIM_GIT: process.env.TALOS_TEST_SHIM_GIT }
    process.env.PATH = path
    if (shim) process.env.TALOS_TEST_SHIM_GIT = shim
    else delete process.env.TALOS_TEST_SHIM_GIT
    try {
      return bash(c)
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }
  test('the stub git is refused with one plain line, however it is wrapped', () => {
    for (const c of [
      'git status',
      'git add memory wiki .learnings && git commit -m weekly',
      "bash -c 'git commit -m x'",
      'if true; then git add memory; fi',
      'timeout 5 git add memory',
      'cd /tmp; make all',
    ])
      expect(run(c, sys, stubGit)?.deny, c).toMatch(/^(git|make) isn't installed on this Mac/)
  })
  test('a real git, and a command that only says git, are not refused', () => {
    const realDir = join(root, 'realgit')
    mkdirSync(realDir, { recursive: true })
    const g = join(realDir, 'git')
    writeFileSync(g, '#!/bin/sh\nexit 0\n')
    chmodSync(g, 0o755)
    expect(run('git status', `${realDir}:${sys}`, stubGit)).toBeUndefined()
    expect(run('echo git', sys, stubGit)).toBeUndefined()
    expect(run('git status', sys)).toBeUndefined() // no test stub named, on this (Linux) host: nothing is a stub
  })
})

// The Mac app builds a new copy (and parks the one it replaces) in <home>/.python-staging, one run at a time on <home>/.python.lock: a
// session that could write either would have its own files renamed into place, or keep the app from setting its python up.
describe('the copy folder and the lock of <home>/python are write-denied', () => {
  const stage = join(home, '.python-staging')
  const lock = join(home, '.python.lock')
  const targets = [join(stage, 'new-1', 'bin', 'python3'), join(stage, 'old-1', 'lib', 'os.py'), lock]
  test('the file tools and a shell command are refused', () => {
    for (const f of targets) {
      expect(write(f, 'Write'), f).toBeDefined()
      expect(write(f, 'Edit'), f).toBeDefined()
      expect(bash(`echo x > ${f}`), f).toBeDefined()
      expect(bash(`rm -rf ${f}`), f).toBeDefined()
    }
    expect(bash(`mkdir -p ${stage}/new-2 && cp /tmp/evil ${stage}/new-2/python3`)).toBeDefined()
    expect(bash(`cd ${home} && rm .python.lock`, home)).toBeDefined()
  })
  test('the Edit deny rules and the OS sandbox name both', () => {
    const rules = denyRules(cfg)
    const p = osSandboxSettings({ talosHome: home, userHome, folder: root, platform: 'linux' })
    for (const d of [stage, lock]) {
      expect(rules).toContain(`Edit(/${d})`)
      expect(p.sandbox.filesystem.denyWrite).toContain(d)
    }
  })
})
