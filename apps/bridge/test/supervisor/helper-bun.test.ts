// #2428: the background helper's LaunchAgent names a bun that is still there after `brew upgrade bun` and its cleanup, and the doctor
// says so when it is not. A scratch Homebrew folder and a fake launchctl: nothing here touches the real ones.
import { afterEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ownProgram } from '@talos-app/testkit'
import { helperBunCheck } from '../../src/doctor-helper.ts'
import { versionOf } from '../../src/supervisor/helper-bun.ts'
import {
  cmdSuperviseLaunchd,
  plistBun,
  SUPERVISE_LABEL,
  SUPERVISE_PLIST,
  type SuperviseLaunchdDeps,
} from '../../src/supervisor/launchd.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'helper-bun-')))
  dirs.push(root)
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
  it('writes the link, not the versioned folder: in ProgramArguments and in PATH', async () => {
    const w = world()
    const old = w.cellar('1.4.4')
    w.binLink('1.4.4')
    expect(await w.run(old, '1.4.4', 'install')).toBe(0)
    expect(w.recorded()).toBe(join(w.brew, 'bin/bun'))
    expect(w.text()).not.toContain('/Cellar/')
    expect(w.text()).toContain(`:${join(w.brew, 'bin')}:`)
  })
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
  it('an existing job on the versioned path is moved over by the next install, once', async () => {
    const w = world()
    const old = w.cellar('1.4.4')
    w.binLink('1.4.4')
    await w.run(old, '1.4.4', 'install')
    // the plist earlier versions wrote
    writeFileSync(w.plist, w.text().replaceAll(join(w.brew, 'bin'), dirname(old)))
    expect(w.recorded()).toBe(old)
    w.calls.length = 0
    expect(await w.run(old, '1.4.4', 'install')).toBe(0)
    expect(w.recorded()).toBe(join(w.brew, 'bin/bun'))
    expect(changes(w.calls).map((c) => c.split(' ')[0])).toEqual(['bootout', 'bootstrap'])
    w.calls.length = 0
    await w.run(old, '1.4.4', 'install')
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
  // the owner is told to upgrade: what is recorded must still be there, and be the new one, once they have (brew upgrade, cleanup)
  const upgraded = (w: ReturnType<typeof world>, formula: string, old: string[]) => {
    for (const v of old) rmSync(join(w.brew, 'Cellar', formula, v), { recursive: true })
    expect(w.check()).toEqual({ level: 'ok', name: "background helper's bun", detail: `${w.recorded()} (1.4.5)` })
  }
  const TOO_OLD = /Bun 1\.3\.\d+ is older than 1\.4\.4/
  it('a too-old Homebrew bun, nothing newer: its link is recorded, the owner is told, and the upgrade puts it right', async () => {
    const w = world()
    const old = w.cellar('1.3.11')
    w.binLink('1.3.11')
    expect(await w.run(old, '1.3.11', 'install')).toBe(0)
    expect(w.recorded()).toBe(join(w.brew, 'bin/bun'))
    expect(w.text()).not.toContain('/Cellar/')
    expect(w.out.join('\n')).toMatch(TOO_OLD)
    w.cellar('1.4.5')
    w.binLink('1.4.5')
    upgraded(w, 'bun', ['1.3.11'])
  })
  it('a bun that is not in a versioned folder is recorded as it is', async () => {
    const w = world()
    w.cellar('1.4.5')
    w.binLink('1.4.5')
    const own = w.program(join(w.userHome, '.bun/bin/bun'), '1.4.4')
    await w.run(own, '1.4.4', 'install')
    expect(w.recorded()).toBe(own)
  })
  it('run by a bun older than the minimum: another that meets it is recorded; with none, the install goes on and says so', async () => {
    const w = world()
    const own = w.program(join(w.userHome, '.bun/bin/bun'), '1.3.11')
    w.cellar('1.4.4')
    const good = w.binLink('1.4.4')
    w.deps.bunCandidates = [join(w.root, 'nowhere/bun'), own, good]
    await w.run(own, '1.3.11', 'install')
    expect(w.recorded()).toBe(good)
    w.deps.bunCandidates = [own]
    w.out.length = 0
    expect(await w.run(own, '1.3.11', 'install')).toBe(0)
    expect(w.recorded()).toBe(own)
    expect(w.out.join('\n')).toContain('Bun 1.3.11 is older than 1.4.4')
  })
})

describe('doctor and status say when the helper cannot start again', () => {
  const installed = async (...flags: string[]) => {
    const w = world()
    const old = w.cellar('1.4.4')
    w.binLink('1.4.4')
    await w.run(old, '1.4.4', 'install', ...flags)
    return { w, old }
  }
  it('the recorded bun is gone: FAIL, with the command that fixes it; status says it too', async () => {
    const { w } = await installed()
    rmSync(join(w.brew, 'Cellar'), { recursive: true })
    const c = w.check()
    expect(c?.level).toBe('FAIL')
    expect(c?.detail).toContain(join(w.brew, 'bin/bun'))
    expect(c?.detail).toMatch(/is not there.*cannot start again.*talos-app supervise launchd install$/s)
    w.out.length = 0
    await w.run('/x/bun', '1.4.4', 'status')
    expect(w.out.join('\n')).toContain('is not there')
  })
  it('older than the minimum: FAIL; does not run: warn; fine: ok', async () => {
    const { w } = await installed()
    expect(w.check()).toEqual({
      level: 'ok',
      name: "background helper's bun",
      detail: `${join(w.brew, 'bin/bun')} (1.4.4)`,
    })
    w.cellar('1.3.11')
    w.binLink('1.3.11')
    expect(w.check()?.level).toBe('FAIL')
    expect(w.check()?.detail).toContain('1.3.11, older than 1.4.4')
    ownProgram(join(w.brew, 'Cellar/bun/1.3.11/bin/bun'), '#!/bin/sh\nexit 1\n')
    expect(w.check()?.level).toBe('warn')
  })
  it('a bun that macOS still checks at its first start is asked once more', () => {
    const w = world()
    const seen = join(w.root, 'seen')
    const bun = ownProgram(
      join(w.root, 'bun'),
      `#!/bin/sh\n[ -e '${seen}' ] && exec echo 1.4.4\n: > '${seen}'\nexec sleep 30\n`,
    )
    expect(versionOf(bun, [500, 15_000])).toBe('1.4.4')
  })
  it('no row when there is no helper, when it serves another home, or off a Mac', async () => {
    expect(world().check()).toBeUndefined()
    const { w } = await installed()
    expect(helperBunCheck(join(w.root, 'other'), w.userHome, 'darwin')).toBeUndefined()
    expect(helperBunCheck(w.home, w.userHome, 'linux')).toBeUndefined()
  })
})
