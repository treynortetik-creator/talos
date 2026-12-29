// After its clone was moved or deleted (#2313): the scheduler's launchd file still names the old folder. The plain run must
// keep the record that proves the job is Talos's, and --remove-chronos must then remove it, from a clone or from the agent folder's own
// copy of the kit (which has no Chronos beside it). A scheduler that runs from another folder is left alone.
// A pretend HOME, and the machine's own PATH with stubs in front of it: launchctl is a recorder, never the real one, and uname says Darwin.
// mac-list: it drives the uninstallers as a Mac, so CI's Macs run it too.
// gate-reads: kit/* apps/chronos/*
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { runAsync } from './run-async.ts'

const REPO = resolve(__dirname, '..')
const KIT = join(REPO, 'kit')
type Sandbox = { home: string; bin: string; log: string }
const recordOf = (sb: Sandbox) => join(sb.home, '.config', 'talos', 'chronos-dir')
const plistOf = (sb: Sandbox, which: 'tick' | 'ui') =>
  join(sb.home, 'Library', 'LaunchAgents', `io.github.chronos.${which}.plist`)
const calls = (sb: Sandbox) => readFileSync(sb.log, 'utf8')

function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'talos-chronos-moved-'))

  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const sb = { home: join(root, 'home'), bin: join(root, 'bin'), log: join(root, 'calls.log') }
  mkdirSync(sb.bin)
  mkdirSync(join(sb.home, 'Library', 'LaunchAgents'), { recursive: true })
  mkdirSync(join(sb.home, '.config', 'talos'), { recursive: true })
  writeFileSync(sb.log, '')
  const stub = (name: string, body: string) => {
    writeFileSync(join(sb.bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(sb.bin, name), 0o755)
  }
  stub('launchctl', `echo "launchctl $*" >> "${sb.log}"`)
  stub('uname', 'case "$1" in -m) echo arm64 ;; *) echo Darwin ;; esac')
  return sb
}
/** Both launchd files as Chronos's installer writes them, naming the folder the scheduler runs from. */
function schedule(sb: Sandbox, runtime: string) {
  const plist = (label: string, args: string[]) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${args.map((a) => `<string>${a}</string>`).join('')}</array></dict></plist>\n`
  writeFileSync(plistOf(sb, 'tick'), plist('io.github.chronos.tick', ['/bin/bash', `${runtime}/bin/chronos-tick.sh`]))
  writeFileSync(
    plistOf(sb, 'ui'),
    plist('io.github.chronos.ui', ['/bin/bash', '-c', 'exec', '/usr/bin/python3', `${runtime}/ui/server.py`]),
  )
}
const record = (sb: Sandbox, dir: string) => writeFileSync(recordOf(sb), `${dir}\n`)
/** The kit as it sits in an agent folder: no apps/chronos beside it. */
function agentKit(sb: Sandbox, name = 'talos-agent') {
  const kit = join(sb.home, name)
  mkdirSync(kit)
  for (const f of ['install.sh', 'uninstall.sh']) cpSync(join(KIT, f), join(kit, f))
  cpSync(join(KIT, 'scripts'), join(kit, 'scripts'), { recursive: true })
  return kit
}
/** A Chronos folder that is there: a tick script, and an uninstaller that notes its call. */
function chronosAt(sb: Sandbox, dir: string) {
  mkdirSync(join(dir, 'bin'), { recursive: true })
  writeFileSync(join(dir, 'bin', 'chronos-tick.sh'), '#!/bin/bash\n')
  writeFileSync(join(dir, 'uninstall.sh'), `#!/bin/bash\necho "uninstaller of ${dir} $*" >> "${sb.log}"\n`)
  chmodSync(join(dir, 'uninstall.sh'), 0o755)
}
/** The uninstaller, beside the file's other tests: each has a pretend home of its own. */
const sh = async (argv: string[], env: Record<string, string>) => {
  const r = await runAsync(argv, { env })
  return { code: r.code, out: r.all }
}
function uninstall(sb: Sandbox, args: string[], kit = KIT, env: Record<string, string> = {}) {
  return sh(['bash', join(kit, 'uninstall.sh'), ...args], {
    PATH: `${sb.bin}:${process.env.PATH}`,
    HOME: sb.home,
    PYTHONDONTWRITEBYTECODE: '1',
    ...env,
  })
}
const left = (sb: Sandbox) => ({
  tick: existsSync(plistOf(sb, 'tick')),
  ui: existsSync(plistOf(sb, 'ui')),
  record: existsSync(recordOf(sb)),
})
const GONE = { tick: false, ui: false, record: false }
const ALL = { tick: true, ui: true, record: true }

describe('kit/uninstall.sh and the scheduler', () => {
  it('after a move, plain uninstall keeps the record so --remove-chronos can remove the job', async () => {
    const sb = sandbox()
    const old = join(sb.home, 'old talos', 'apps', 'chronos')
    schedule(sb, old)
    record(sb, old)
    const kit = agentKit(sb)
    const a = await uninstall(sb, [], kit)
    expect(a.code, a.out).toBe(0)
    expect(left(sb), a.out).toEqual(ALL)
    expect(readFileSync(recordOf(sb), 'utf8').trim()).toBe(old)
    const b = await uninstall(sb, ['--remove-chronos'], kit)
    expect({ code: b.code, ...left(sb) }, b.out).toEqual({ code: 0, ...GONE })
    expect(calls(sb)).toMatch(/launchctl bootout gui\/\d+\/io\.github\.chronos\.tick/)
  })

  it('a stale record never authorizes purging another scheduler', async () => {
    const sb = sandbox()
    const own = join(sb.home, 'mychronos')
    schedule(sb, own)
    record(sb, join(sb.home, 'old-talos', 'apps', 'chronos'))

    chronosAt(sb, own)
    const r = await uninstall(sb, ['--purge-chronos', '--yes'], agentKit(sb))
    expect(r.code, r.out).toBe(1)
    expect(left(sb).tick).toBe(true)
    expect(left(sb).ui).toBe(true)
    expect(calls(sb)).toBe('')
  })
  it("the agent folder's own copy never asks the system launchctl for a HOME that is not the user's", async () => {
    const sb = sandbox()
    const old = join(sb.home, 'old-talos', 'apps', 'chronos')
    schedule(sb, old)
    record(sb, old)
    // the recorder stands as the system launchctl, and this pretend HOME is not the real one
    const env = {
      CHRONOS_TEST_MODE: '1',
      CHRONOS_SYSTEM_LAUNCHCTL: join(sb.bin, 'launchctl'),
      CHRONOS_REAL_HOME: sb.bin,
    }
    const r = await uninstall(sb, ['--remove-chronos'], agentKit(sb), env)
    expect(r.out).toContain('not unloaded')
    expect(calls(sb)).toBe('')
  })

  it('a Chronos uninstaller that fails keeps the record, so the next run finds it again', async () => {
    const sb = sandbox()
    const own = join(sb.home, 'mychronos')
    chronosAt(sb, own)
    schedule(sb, own)
    record(sb, own)
    const works = readFileSync(join(own, 'uninstall.sh'), 'utf8')
    writeFileSync(join(own, 'uninstall.sh'), `${works}exit 1\n`)
    const r = await uninstall(sb, ['--remove-chronos'])
    expect(r.code, r.out).toBe(1)
    expect(readFileSync(recordOf(sb), 'utf8').trim()).toBe(own)
    writeFileSync(join(own, 'uninstall.sh'), works)
    const again = await uninstall(sb, ['--remove-chronos'])
    expect(again.code, again.out).toBe(0)
    expect(existsSync(recordOf(sb))).toBe(false)
  })
})
