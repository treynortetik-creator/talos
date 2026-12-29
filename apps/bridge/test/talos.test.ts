import { afterEach, describe, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fakeProgram } from '@talos-app/testkit'
import { ACCOUNT_HOME_TEST, runTalos } from '../src/talos.ts'

const dirs: string[] = []
function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'talos-cli-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  ACCOUNT_HOME_TEST.home = null
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function cliIO() {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    },
  }
}

describe('talos update, rollback and restore', () => {
  const fakeKit = (marker: string) => {
    const vendor = tmp()
    const bin = join(vendor, 'current', 'talos-kit', 'bin')
    mkdirSync(bin, { recursive: true })
    fakeProgram(join(bin, 'talos-update'), `#!/bin/sh\necho "$@" > "${marker}"\n`)
    return vendor
  }

  test("without a terminal (the agent): the installed kit's updater runs; a kit folder chosen another way is refused and never started", async () => {
    const marker = join(tmp(), 'ran')
    const vendor = fakeKit(marker)
    const { io } = cliIO()
    const run = (args: string[], env: Record<string, string>) => runTalos(args, { ...io, isTerminal: false }, env)
    expect(await run(['update'], { TALOS_KIT_HOME: vendor })).toBe(2)
    expect(await run(['rollback', '--vendor', vendor], {})).toBe(2)
    expect(existsSync(marker)).toBe(false)
    // the installed kit (the default place under the ACCOUNT's home, which ACCOUNT_HOME_TEST stands in for here): its updater
    // runs, with the arguments as given
    const home = tmp()
    ACCOUNT_HOME_TEST.home = home
    const installed = join(home, '.local', 'share', 'talos', 'kit', 'current', 'talos-kit', 'bin')
    mkdirSync(installed, { recursive: true })
    fakeProgram(join(installed, 'talos-update'), `#!/bin/sh\necho "$@" > "${marker}"\n`)
    expect(await run(['update', '--dry-run'], { HOME: home })).toBe(0)
    expect(readFileSync(marker, 'utf8').trim()).toBe('update --dry-run')
    rmSync(marker)
    expect(await run(['update'], { HOME: vendor })).toBe(2)
    expect(existsSync(marker)).toBe(false)
  })
})

// `talos` run as a program, from a copy of src/ with no node_modules next to it, the state of a clone after a bad update.
describe('talos as a program: the early exits never load the full CLI', () => {
  function copyWithTrap() {
    const root = tmp()
    const src = join(root, 'apps', 'bridge', 'src')
    cpSync(resolve(import.meta.dir, '..', 'src'), src, { recursive: true })
    cpSync(resolve(import.meta.dir, '..', 'package.json'), join(root, 'apps', 'bridge', 'package.json'))
    // Any load of cli-main.ts, the file that pulls in the relay, sqlite and the MCP SDK, now throws a recognisable error.
    writeFileSync(join(src, 'cli-main.ts'), "throw new Error('TRAP: cli-main.ts was loaded')\n")
    const run = (...args: string[]) => {
      const r = Bun.spawnSync(['bun', join(src, 'talos.ts'), ...args], {
        cwd: root,
        env: { PATH: process.env.PATH ?? '', HOME: root, TALOS_APP_HOME: join(root, 'home') },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      })
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
    }
    return { run }
  }

  test('the updater enforces account ownership even when the full CLI cannot load', () => {
    const { run } = copyWithTrap()
    const result = run('update')
    expect(result.code).toBe(2)
    expect(result.err).toContain('HOME')
    expect(run('commands').out).toContain('rollback')
  })
})
