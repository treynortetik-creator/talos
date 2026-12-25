// G2: the root ./install.sh on a Mac with NO Apple command line tools. /usr/bin/python3 there is a stub that opens an install dialog
// when run, so the pre-flight must not run it, and the Talos app's own python3 (TALOS_PYTHON) must be enough. The fake machine is the
// sandbox's private PATH (a per-test folder): a `uname` that says Darwin, an `xcode-select` that fails, and a python3 that leaves a
// mark when run (named by TALOS_TEST_SHIM_PYTHON, which only tests set).
import { chmodSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runAside as run, type Sandbox, sandbox, which } from './root-install-harness.ts'

function put(sb: Sandbox, name: string, body: string) {
  rmSync(join(sb.bin, name), { force: true })
  writeFileSync(join(sb.bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(sb.bin, name), 0o755)
}

function fakeMac(sb: Sandbox) {
  const mark = join(sb.root, 'stub-ran')
  put(sb, 'uname', 'echo Darwin')
  put(sb, 'xcode-select', 'exit 2')
  put(sb, 'python3', `echo "$0 $*" >> ${mark}; exit 1`)
  return { mark, env: { TALOS_TEST_SHIM_PYTHON: join(sb.bin, 'python3') } }
}

describe.concurrent('root install.sh with no command line tools', () => {
  it('never runs the python3 stub: it is refused as a python, and the line says so', async () => {
    const sb = sandbox()
    const m = fakeMac(sb)
    const r = await run(sb, ['--yes'], m.env)
    expect(r.code, r.out).toBe(3)
    expect(r.stderr).toContain('python3 3.9 or newer: not found')
    expect(existsSync(m.mark)).toBe(false)
  })

  it('TALOS_PYTHON is enough: the python line passes through it and the stub never runs', async () => {
    const sb = sandbox()
    const m = fakeMac(sb)
    const real = which('python3')
    if (!real) return
    const r = await run(sb, ['--yes', '--dry-run'], { ...m.env, TALOS_PYTHON: real })
    expect(r.stderr).not.toContain('python3 3.9 or newer')
    expect(r.out).toContain('found python3')
    expect(existsSync(m.mark)).toBe(false)
  })
})
