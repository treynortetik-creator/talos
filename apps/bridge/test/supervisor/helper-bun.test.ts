// #2428: the background helper's LaunchAgent names a bun that is still there after `brew upgrade bun` and its cleanup, and the doctor
// says so when it is not. A scratch Homebrew folder and a fake launchctl: nothing here touches the real ones.
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ownProgram } from '@talos-app/testkit'
import { helperBunCheck } from '../../src/doctor-helper.ts'
import {
  cmdSuperviseLaunchd,
  plistBun,
  SUPERVISE_LABEL,
  SUPERVISE_PLIST,
  type SuperviseLaunchdDeps,
} from '../../src/supervisor/launchd.ts'
import { testTempDir } from '../temp-dirs.ts'

function world() {
  const root = realpathSync(testTempDir('helper-bun-'))
  const brew = join(root, 'homebrew')
  const userHome = join(root, 'user')
  const home = join(userHome, 'talos-home')
  const cli = join(userHome, 'Talos/apps/bridge/src/cli.ts')
  for (const d of [home, dirname(cli), join(brew, 'bin'), join(brew, 'opt')]) mkdirSync(d, { recursive: true })
  writeFileSync(cli, '')
  /** A program that answers --version the way bun does. */
  const program = (path: string, version: string) => {
    mkdirSync(dirname(path), { recursive: true })
    return ownProgram(path, `#!/bin/sh\necho ${version}\n`)
  }
  const cellar = (version: string, formula = 'bun') =>
    program(join(brew, 'Cellar', formula, version, 'bin/bun'), version)
  const link = (at: string, to: string) => {
    rmSync(at, { force: true, recursive: true })
    symlinkSync(to, at)
    return at
  }
  const binLink = (version: string) => link(join(brew, 'bin/bun'), join('..', 'Cellar/bun', version, 'bin/bun'))
  const calls: string[] = []
  let loaded: number | null | undefined
  const deps: SuperviseLaunchdDeps = {
    platform: 'darwin',
    uid: 501,
    userHome,
    cli,
    bunCandidates: [],
    lockHeld: () => false,
    launchctl: async (a) => {
      calls.push(a.join(' '))
      if (a[0] === 'print')
        return a[1]?.endsWith(`/${SUPERVISE_LABEL}`) && loaded !== undefined
          ? { code: 0, stdout: loaded === null ? 'state = not running\n' : `\tpid = ${loaded}\n`, stderr: '' }
          : { code: 113, stdout: '', stderr: '' }
      if (a[0] === 'bootout') loaded = undefined
      if (a[0] === 'bootstrap') loaded = 4000
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  const out: string[] = []
  const err: string[] = []
  let clock = 0
  const io = {
    out: (l: string) => void out.push(l),
    err: (l: string) => void err.push(l),
    prompt: async () => '',
    sleep: async (ms: number) => {
      clock += ms
    },
    now: () => clock,
  }
  const plist = join(userHome, 'Library/LaunchAgents', SUPERVISE_PLIST)
  const text = () => readFileSync(plist, 'utf8')
  return {
    root,
    brew,
    userHome,
    home,
    calls,
    out,
    err,
    plist,
    text,
    program,
    cellar,
    link,
    binLink,
    deps,
    setLoaded: (v: number | null | undefined) => {
      loaded = v
    },
    recorded: () => plistBun(text()),
    /** The install, run by `bun` (what process.execPath is in that process). */
    run: (bun: string, version: string, ...a: string[]) =>
      cmdSuperviseLaunchd({ home, userHome } as never, a, io, { ...deps, bun, runningVersion: version }),
    check: () => helperBunCheck(home, userHome, 'darwin'),
  }
}

const changes = (calls: string[]) => calls.filter((c) => /^(bootout|bootstrap|kickstart)/.test(c))

describe('install records a bun that survives a Homebrew upgrade', () => {
  it('upgrade, then cleanup: the recorded bun still runs, and the next install changes nothing', async () => {
    const w = world()
    const old = w.cellar('1.4.4')
    w.binLink('1.4.4')
    await w.run(old, '1.4.4', 'install')
    const next = w.cellar('1.4.5')
    w.binLink('1.4.5')
    rmSync(join(w.brew, 'Cellar/bun/1.4.4'), { recursive: true })
    expect(existsSync(w.recorded() ?? '')).toBe(true)
    expect(w.check()?.level).toBe('ok')
    w.calls.length = 0
    expect(await w.run(next, '1.4.5', 'install')).toBe(0)
    expect(changes(w.calls)).toEqual([])
  })
  it('a job whose bun is gone (loaded, no process) is set up again on the bun that is there', async () => {
    const w = world()
    const old = w.cellar('1.4.4')
    w.binLink('1.4.4')
    await w.run(old, '1.4.4', 'install')
    writeFileSync(w.plist, w.text().replaceAll(join(w.brew, 'bin'), dirname(old)))
    rmSync(join(w.brew, 'Cellar/bun/1.4.4'), { recursive: true })
    const next = w.cellar('1.4.5')
    w.binLink('1.4.5')
    w.setLoaded(null)
    expect(await w.run(next, '1.4.5', 'install')).toBe(0)
    expect(w.recorded()).toBe(join(w.brew, 'bin/bun'))
  })
  it('a link that is dangling, or leads to a bun older than the minimum, is not taken', async () => {
    const w = world()
    const bun = w.cellar('1.4.4')
    w.binLink('9.9.9')
    await w.run(bun, '1.4.4', 'install')
    expect(w.recorded()).toBe(bun)
    w.cellar('1.3.11')
    w.binLink('1.3.11')
    await w.run(bun, '1.4.4', 'install')
    expect(w.recorded()).toBe(bun)
  })
})
