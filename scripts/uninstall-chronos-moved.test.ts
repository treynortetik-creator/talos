// Leaving Talos after its clone was moved or deleted (#2313): the scheduler's launchd file still names the old folder. The plain run must
// keep the record that proves the job is Talos's, and --remove-chronos must then remove it, from a clone or from the agent folder's own
// copy of the kit (which has no Chronos beside it). A scheduler that runs from another folder is left alone.
// A pretend HOME, and the machine's own PATH with stubs in front of it: launchctl is a recorder, never the real one, and uname says Darwin.
// mac-list: it drives the uninstallers as a Mac, so CI's Macs run it too.
// gate-reads: kit/* apps/chronos/*
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, expect, it } from 'vitest'

const REPO = resolve(__dirname, '..')
const KIT = join(REPO, 'kit')
const BUNDLED = join(REPO, 'apps', 'chronos')
type Sandbox = { home: string; bin: string; log: string }
const made: string[] = []
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true })
})
const recordOf = (sb: Sandbox) => join(sb.home, '.config', 'talos', 'chronos-dir')
const plistOf = (sb: Sandbox, which: 'tick' | 'ui') =>
  join(sb.home, 'Library', 'LaunchAgents', `io.github.chronos.${which}.plist`)
const calls = (sb: Sandbox) => readFileSync(sb.log, 'utf8')

function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'talos-chronos-moved-'))
  made.push(root)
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
function uninstall(sb: Sandbox, args: string[], kit = KIT, env: Record<string, string> = {}) {
  const r = spawnSync('bash', [join(kit, 'uninstall.sh'), ...args], {
    encoding: 'utf8',
    env: { PATH: `${sb.bin}:${process.env.PATH}`, HOME: sb.home, PYTHONDONTWRITEBYTECODE: '1', ...env },
  })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}
const left = (sb: Sandbox) => ({
  tick: existsSync(plistOf(sb, 'tick')),
  ui: existsSync(plistOf(sb, 'ui')),
  record: existsSync(recordOf(sb)),
})
const GONE = { tick: false, ui: false, record: false }
const ALL = { tick: true, ui: true, record: true }

for (const from of ['the moved clone', 'the agent folder']) {
  const kitFor = (sb: Sandbox) => (from === 'the moved clone' ? KIT : agentKit(sb))

  it(`the old clone is gone, run from ${from}: the plain run keeps the record, --remove-chronos removes the job`, () => {
    const sb = sandbox()
    const old = join(sb.home, 'old talos', 'apps', 'chronos')
    schedule(sb, old)
    record(sb, old)
    const kit = kitFor(sb)
    const a = uninstall(sb, [], kit)
    expect(a.code, a.out).toBe(0)
    expect(left(sb), a.out).toEqual(ALL)
    expect(readFileSync(recordOf(sb), 'utf8').trim()).toBe(old)
    expect(a.out).toContain('kept chronos-dir')
    const b = uninstall(sb, ['--remove-chronos'], kit)
    expect({ code: b.code, ...left(sb) }, b.out).toEqual({ code: 0, ...GONE })
    expect(calls(sb)).toMatch(/launchctl bootout gui\/\d+\/io\.github\.chronos\.tick/)
    expect(calls(sb)).toMatch(/launchctl bootout gui\/\d+\/io\.github\.chronos\.ui/)
  })

  it(`the same with --remove-chronos as the first command, from ${from}`, () => {
    const sb = sandbox()
    const old = join(sb.home, 'old-talos', 'apps', 'chronos')
    schedule(sb, old)
    record(sb, old)
    const r = uninstall(sb, ['--remove-chronos'], kitFor(sb))
    expect({ code: r.code, ...left(sb) }, r.out).toEqual({ code: 0, ...GONE })
  })

  it(`a clone that was in Documents ran the scheduler from its copy: removed too, from ${from}`, () => {
    const sb = sandbox()
    const live = join(sb.home, '.local', 'share', 'chronos')
    mkdirSync(live, { recursive: true })
    schedule(sb, live)
    record(sb, join(sb.home, 'Documents', 'talos', 'apps', 'chronos'))
    const kit = kitFor(sb)
    const a = uninstall(sb, [], kit)
    expect({ code: a.code, ...left(sb) }, a.out).toEqual({ code: 0, ...ALL })
    const b = uninstall(sb, ['--remove-chronos'], kit)
    expect({ code: b.code, ...left(sb) }, b.out).toEqual({ code: 0, ...GONE })
  })

  it(`the record names a gone clone and the scheduler runs from another folder: left alone, from ${from}`, () => {
    for (const there of [true, false]) {
      const sb = sandbox()
      const own = join(sb.home, 'mychronos')
      if (there) chronosAt(sb, own)
      schedule(sb, own)
      record(sb, join(sb.home, 'old-talos', 'apps', 'chronos'))
      const kit = kitFor(sb)
      for (const args of [[], ['--remove-chronos'], ['--purge-chronos', '--yes']]) {
        const r = uninstall(sb, args, kit)
        expect(r.code, r.out).toBe(args.length ? 1 : 0)
        if (args.length) expect(r.out).toContain(own)
        expect(left(sb), r.out).toEqual({ tick: true, ui: true, record: false })
      }
      expect(calls(sb)).toBe('')
    }
  })
}

it("a record whose folder is still there does not unload an owner's scheduler that runs from another folder", () => {
  const sb = sandbox()
  const own = join(sb.home, 'mychronos')
  chronosAt(sb, own)
  schedule(sb, own)
  const r1 = uninstall(sb, []) // no record at all
  expect(r1.code, r1.out).toBe(0)
  mkdirSync(join(sb.home, '.config', 'talos'), { recursive: true })
  record(sb, BUNDLED)
  const r = uninstall(sb, ['--remove-chronos'])
  expect(r.code, r.out).toBe(1)
  expect(r.out).toContain(`${own}/uninstall.sh`)
  expect({ tick: left(sb).tick, ui: left(sb).ui }).toEqual({ tick: true, ui: true })
  expect(calls(sb)).toBe('')
})

it("nor does an older kit's leftover clone, with no record", () => {
  const sb = sandbox()
  const own = join(sb.home, 'mychronos')
  chronosAt(sb, own)
  chronosAt(sb, join(sb.home, '.local', 'share', 'talos', 'chronos'))
  schedule(sb, own)
  const r = uninstall(sb, ['--remove-chronos'])
  expect(r.code, r.out).toBe(1)
  expect(left(sb).tick).toBe(true)
  expect(calls(sb)).toBe('')
})

it("a git checkout in ~/.local/share/chronos is the owner's, not the copy of a clone that was in Documents", () => {
  const sb = sandbox()
  const live = join(sb.home, '.local', 'share', 'chronos')
  chronosAt(sb, live)
  mkdirSync(join(live, '.git'))
  schedule(sb, live)
  record(sb, join(sb.home, 'Documents', 'talos', 'apps', 'chronos'))
  const r = uninstall(sb, ['--remove-chronos'], agentKit(sb))
  expect(r.code, r.out).toBe(1)
  expect(left(sb).tick).toBe(true)
  expect(calls(sb)).toBe('')
})

it('a gone clone that was not in Documents never made the copy the scheduler runs from: the agent folder leaves it alone', () => {
  const sb = sandbox()
  const live = join(sb.home, '.local', 'share', 'chronos')
  mkdirSync(live, { recursive: true })
  schedule(sb, live)
  record(sb, join(sb.home, 'talos', 'apps', 'chronos'))
  const r = uninstall(sb, ['--remove-chronos'], agentKit(sb))
  expect(r.code, r.out).toBe(1)
  expect(left(sb).tick).toBe(true)
  expect(calls(sb)).toBe('')
})

// ~/apps/chronos is beside an agent folder in the home folder, as apps/chronos is beside kit/ in a clone: only a clone has a copy of its own
for (const agent of ['talos-agent', 'kit']) {
  for (const args of [['--remove-chronos'], ['--purge-chronos', '--yes']]) {
    it(`an owner's own ~/apps/chronos is not the copy of the agent folder ~/${agent}: ${args[0]} leaves it alone`, () => {
      const own = (sb: Sandbox) => join(sb.home, 'apps', 'chronos')
      const running = sandbox()
      chronosAt(running, own(running))
      schedule(running, own(running))
      const r = uninstall(running, args, agentKit(running, agent))
      expect({ code: r.code, ...left(running) }, r.out).toEqual({ code: 1, tick: true, ui: true, record: false })
      expect(r.out).toContain(`${own(running)}/uninstall.sh`)
      expect(calls(running)).toBe('')
      // nor with an older kit's leftover clone at hand, a stale record, or nothing scheduled
      const leftover = sandbox()
      chronosAt(leftover, own(leftover))
      chronosAt(leftover, join(leftover.home, '.local', 'share', 'talos', 'chronos'))
      schedule(leftover, own(leftover))
      const stale = sandbox()
      chronosAt(stale, own(stale))
      schedule(stale, own(stale))
      record(stale, join(stale.home, 'old-talos', 'apps', 'chronos'))
      const idle = sandbox()
      chronosAt(idle, own(idle))
      for (const sb of [leftover, stale, idle]) {
        const x = uninstall(sb, args, agentKit(sb, agent))
        expect(x.code, x.out).toBe(1)
        expect(left(sb).tick, x.out).toBe(sb !== idle)
        expect(calls(sb)).toBe('')
      }
    })
  }
}

it('the scheduler of another whole Talos clone is still removed with the recorded uninstaller', () => {
  const sb = sandbox()
  const other = join(sb.home, 'talos-2')
  chronosAt(sb, join(other, 'apps', 'chronos'))
  mkdirSync(join(other, 'kit'))
  cpSync(join(KIT, 'install.sh'), join(other, 'kit', 'install.sh'))
  cpSync(join(REPO, 'package.json'), join(other, 'package.json'))
  schedule(sb, join(other, 'apps', 'chronos'))
  record(sb, BUNDLED)
  const r = uninstall(sb, ['--remove-chronos'])
  expect({ code: r.code, ...left(sb) }, r.out).toEqual({ code: 0, ...GONE })
})

it("a scheduler on a disk that is not plugged in may be the owner's own: no uninstaller at hand unloads it", () => {
  for (const at of ['record', 'leftover']) {
    const sb = sandbox()
    schedule(sb, '/Volumes/talos-test-no-such-disk/chronos')
    if (at === 'record') record(sb, BUNDLED)
    else chronosAt(sb, join(sb.home, '.local', 'share', 'talos', 'chronos'))
    const r = uninstall(sb, ['--remove-chronos'])
    expect(r.code, r.out).toBe(1)
    expect(r.out).toContain('/Volumes/talos-test-no-such-disk/chronos')
    expect(left(sb).tick).toBe(true)
    expect(calls(sb)).toBe('')
  }
})

for (const from of ['the moved clone', 'the agent folder']) {
  it(`a recorded folder that is half deleted (no usable uninstall.sh, files missing) counts as gone, from ${from}`, () => {
    for (const what of ['no uninstall.sh', 'not executable']) {
      const sb = sandbox()
      const old = join(sb.home, 'old-talos', 'apps', 'chronos')
      chronosAt(sb, old)
      writeFileSync(join(old, 'bin', 'chronos'), '')
      if (what === 'not executable') chmodSync(join(old, 'uninstall.sh'), 0o644)
      else rmSync(join(old, 'uninstall.sh'))
      schedule(sb, old)
      record(sb, old)
      const kit = from === 'the moved clone' ? KIT : agentKit(sb)
      const a = uninstall(sb, [], kit)
      expect({ code: a.code, ...left(sb) }, a.out).toEqual({ code: 0, ...ALL })
      const b = uninstall(sb, ['--remove-chronos'], kit)
      expect({ code: b.code, ...left(sb) }, b.out).toEqual({ code: 0, ...GONE })
    }
  })
}

it('a whole Chronos folder that only has no uninstall.sh is not gone: its scheduler is left alone', () => {
  const sb = sandbox()
  const own = join(sb.home, 'mychronos')
  chronosAt(sb, own)
  rmSync(join(own, 'uninstall.sh'))
  mkdirSync(join(own, 'lib'))
  for (const f of ['install.sh', 'bin/chronos', 'lib/chronoslib.py']) writeFileSync(join(own, f), '')
  schedule(sb, own)
  record(sb, own)
  const r = uninstall(sb, ['--remove-chronos'], agentKit(sb))
  expect(r.code, r.out).toBe(1)
  expect(r.out).toContain(own)
  expect(left(sb).tick).toBe(true)
  expect(calls(sb)).toBe('')
})

it('only the web page job is left, from the gone clone: removed', () => {
  const sb = sandbox()
  const old = join(sb.home, 'old-talos', 'apps', 'chronos')
  schedule(sb, old)
  rmSync(plistOf(sb, 'tick'))
  record(sb, old)
  const kit = agentKit(sb)
  expect(uninstall(sb, [], kit).code).toBe(0)
  expect(existsSync(recordOf(sb))).toBe(true)
  const r = uninstall(sb, ['--remove-chronos'], kit)
  expect({ code: r.code, ...left(sb) }, r.out).toEqual({ code: 0, ...GONE })
})

it('--purge-chronos with no Chronos uninstaller anywhere removes the job and says the data is still there', () => {
  const sb = sandbox()
  const old = join(sb.home, 'old-talos', 'apps', 'chronos')
  schedule(sb, old)
  record(sb, old)
  mkdirSync(join(sb.home, '.chronos'))
  const r = uninstall(sb, ['--purge-chronos', '--yes'], agentKit(sb))
  expect(r.code, r.out).toBe(1)
  expect(left(sb).tick).toBe(false)
  expect(existsSync(join(sb.home, '.chronos'))).toBe(true)
  expect(r.out).toContain(join(sb.home, '.chronos'))
  expect(r.out).toMatch(/not deleted/)
})

it('--purge-chronos from the moved clone deletes the data and the job', () => {
  const sb = sandbox()
  const old = join(sb.home, 'old-talos', 'apps', 'chronos')
  schedule(sb, old)
  record(sb, old)
  mkdirSync(join(sb.home, '.chronos'))
  const r = uninstall(sb, ['--purge-chronos', '--yes'])
  expect({ code: r.code, ...left(sb) }, r.out).toEqual({ code: 0, ...GONE })
  expect(existsSync(join(sb.home, '.chronos'))).toBe(false)
})

it("the agent folder's own copy never asks the system launchctl for a HOME that is not the user's", () => {
  const sb = sandbox()
  const old = join(sb.home, 'old-talos', 'apps', 'chronos')
  schedule(sb, old)
  record(sb, old)
  // the recorder stands as the system launchctl, and this pretend HOME is not the real one
  const env = { CHRONOS_TEST_MODE: '1', CHRONOS_SYSTEM_LAUNCHCTL: join(sb.bin, 'launchctl'), CHRONOS_REAL_HOME: sb.bin }
  const r = uninstall(sb, ['--remove-chronos'], agentKit(sb), env)
  expect(r.out).toContain('not unloaded')
  expect(calls(sb)).toBe('')
})
