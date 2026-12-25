// Leaving Talos in kit/UNINSTALL.md's own order (#2208): ./uninstall.sh, then ./uninstall.sh --remove-chronos. The first run must not lose
// the record of where Chronos is (~/.config/talos/chronos-dir), and the second also finds this clone's own copy without it.
// And after its clone was moved or deleted (#2313): the scheduler's launchd file still names the old folder. The plain run must
// keep the record that proves the job is Talos's, and --remove-chronos must then remove it, from a clone or from the agent folder's own
// copy of the kit (which has no Chronos beside it). A scheduler that runs from another folder is left alone.
// A pretend HOME, and the machine's own PATH with stubs in front of it: launchctl is a recorder, never the real one, and uname says Darwin.
// mac-list: it drives the uninstallers as a Mac, so CI's Macs run it too.
// gate-reads: kit/* apps/chronos/*
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { runAsync } from './run-async.ts'

const REPO = resolve(__dirname, '..')
const KIT = join(REPO, 'kit')
const BUNDLED = join(REPO, 'apps', 'chronos')
type Sandbox = { home: string; bin: string; log: string }
const made: string[] = []
afterAll(() => {
  for (const d of made) {
    spawnSync('chmod', ['-R', 'u+w', d]) // a plugin release is read-only
    rmSync(d, { recursive: true, force: true })
  }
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

describe.concurrent('kit/uninstall.sh and the scheduler', () => {
  it(
    'UNINSTALL.md step 1 in its own order: uninstall.sh, then --remove-chronos, unloads the scheduler',
    async () => {
      // a real kit install with this clone's Chronos, nothing loaded
      const sb = sandbox()
      const agent = join(sb.home, 'talos-agent')
      writeFileSync(join(sb.bin, 'plutil'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      writeFileSync(join(sb.bin, 'claude'), '#!/bin/sh\necho "2.1.330 (Claude Code)"\n', { mode: 0o755 })
      const i = await sh(['bash', join(KIT, 'install.sh'), '--agent-dir', agent, '--no-load'], {
        PATH: `${sb.bin}:${process.env.PATH}`,
        HOME: sb.home,
        GIT_CONFIG_GLOBAL: '/dev/null',
        PYTHONDONTWRITEBYTECODE: '1',
        TALOS_INSTALL_OS: 'Darwin',
        TALOS_INSTALL_MEMSEARCH_DEFAULT: 'off', // a new agent's search downloads a venv and a model: not in tests
      })
      expect(i.code, i.out).toBe(0)
      expect(existsSync(plistOf(sb, 'tick')), i.out).toBe(true)
      const a = await uninstall(sb, ['--agent-dir', agent])
      expect(a.code, a.out).toBe(0)
      expect(existsSync(plistOf(sb, 'tick')), 'a plain uninstall keeps Chronos').toBe(true)
      expect(readFileSync(recordOf(sb), 'utf8').trim()).toBe(BUNDLED)
      expect(a.out).toContain('kept chronos-dir')
      expect(a.out).toContain('--remove-chronos')
      const b = await uninstall(sb, ['--remove-chronos'])
      expect({ code: b.code, plistLeft: existsSync(plistOf(sb, 'tick')) }, b.out).toEqual({ code: 0, plistLeft: false })
      expect(
        existsSync(join(sb.home, '.config', 'talos')),
        'the record goes with Chronos, and so does the empty folder',
      ).toBe(false)
    },
    scaled(300_000),
  )

  for (const from of ['the moved clone', 'the agent folder']) {
    const kitFor = (sb: Sandbox) => (from === 'the moved clone' ? KIT : agentKit(sb))

    it(`the old clone is gone, run from ${from}: the plain run keeps the record, --remove-chronos removes the job`, async () => {
      const sb = sandbox()
      const old = join(sb.home, 'old talos', 'apps', 'chronos')
      schedule(sb, old)
      record(sb, old)
      const kit = kitFor(sb)
      const a = await uninstall(sb, [], kit)
      expect(a.code, a.out).toBe(0)
      expect(left(sb), a.out).toEqual(ALL)
      expect(readFileSync(recordOf(sb), 'utf8').trim()).toBe(old)
      expect(a.out).toContain('kept chronos-dir')
      const b = await uninstall(sb, ['--remove-chronos'], kit)
      expect({ code: b.code, ...left(sb) }, b.out).toEqual({ code: 0, ...GONE })
      expect(calls(sb)).toMatch(/launchctl bootout gui\/\d+\/io\.github\.chronos\.tick/)
      expect(calls(sb)).toMatch(/launchctl bootout gui\/\d+\/io\.github\.chronos\.ui/)
    })

    it(`a clone that was in Documents ran the scheduler from its copy: removed too, from ${from}`, async () => {
      const sb = sandbox()
      const live = join(sb.home, '.local', 'share', 'chronos')
      mkdirSync(live, { recursive: true })
      schedule(sb, live)
      record(sb, join(sb.home, 'Documents', 'talos', 'apps', 'chronos'))
      const kit = kitFor(sb)
      const a = await uninstall(sb, [], kit)
      expect({ code: a.code, ...left(sb) }, a.out).toEqual({ code: 0, ...ALL })
      const b = await uninstall(sb, ['--remove-chronos'], kit)
      expect({ code: b.code, ...left(sb) }, b.out).toEqual({ code: 0, ...GONE })
    })

    it(`the record names a gone clone and the scheduler runs from another folder: left alone, from ${from}`, async () => {
      for (const there of [true, false]) {
        const sb = sandbox()
        const own = join(sb.home, 'mychronos')
        if (there) chronosAt(sb, own)
        schedule(sb, own)
        record(sb, join(sb.home, 'old-talos', 'apps', 'chronos'))
        const kit = kitFor(sb)
        for (const args of [[], ['--remove-chronos'], ['--purge-chronos', '--yes']]) {
          const r = await uninstall(sb, args, kit)
          expect(r.code, r.out).toBe(args.length ? 1 : 0)
          if (args.length) expect(r.out).toContain(own)
          expect(left(sb), r.out).toEqual({ tick: true, ui: true, record: false })
        }
        expect(calls(sb)).toBe('')
      }
    })
  }

  it("a record whose folder is still there does not unload an owner's scheduler that runs from another folder", async () => {
    const sb = sandbox()
    const own = join(sb.home, 'mychronos')
    chronosAt(sb, own)
    schedule(sb, own)
    const r1 = await uninstall(sb, []) // no record at all
    expect(r1.code, r1.out).toBe(0)
    mkdirSync(join(sb.home, '.config', 'talos'), { recursive: true })
    record(sb, BUNDLED)
    const r = await uninstall(sb, ['--remove-chronos'])
    expect(r.code, r.out).toBe(1)
    expect(r.out).toContain(`${own}/uninstall.sh`)
    expect({ tick: left(sb).tick, ui: left(sb).ui }).toEqual({ tick: true, ui: true })
    expect(calls(sb)).toBe('')
  })

  it("nor does an older kit's leftover clone, with no record", async () => {
    const sb = sandbox()
    const own = join(sb.home, 'mychronos')
    chronosAt(sb, own)
    chronosAt(sb, join(sb.home, '.local', 'share', 'talos', 'chronos'))
    schedule(sb, own)
    const r = await uninstall(sb, ['--remove-chronos'])
    expect(r.code, r.out).toBe(1)
    expect(left(sb).tick).toBe(true)
    expect(calls(sb)).toBe('')
  })

  it("a git checkout in ~/.local/share/chronos is the owner's, not the copy of a clone that was in Documents", async () => {
    const sb = sandbox()
    const live = join(sb.home, '.local', 'share', 'chronos')
    chronosAt(sb, live)
    mkdirSync(join(live, '.git'))
    schedule(sb, live)
    record(sb, join(sb.home, 'Documents', 'talos', 'apps', 'chronos'))
    const r = await uninstall(sb, ['--remove-chronos'], agentKit(sb))
    expect(r.code, r.out).toBe(1)
    expect(left(sb).tick).toBe(true)
    expect(calls(sb)).toBe('')
  })

  it('a gone clone that was not in Documents never made the copy the scheduler runs from: the agent folder leaves it alone', async () => {
    const sb = sandbox()
    const live = join(sb.home, '.local', 'share', 'chronos')
    mkdirSync(live, { recursive: true })
    schedule(sb, live)
    record(sb, join(sb.home, 'talos', 'apps', 'chronos'))
    const r = await uninstall(sb, ['--remove-chronos'], agentKit(sb))
    expect(r.code, r.out).toBe(1)
    expect(left(sb).tick).toBe(true)
    expect(calls(sb)).toBe('')
  })

  // ~/apps/chronos is beside an agent folder in the home folder, as apps/chronos is beside kit/ in a clone: only a clone has a copy of its own
  for (const [agent, args] of [
    ['talos-agent', ['--remove-chronos']],
    ['kit', ['--purge-chronos', '--yes']],
  ] as const) {
    it(`an owner's own ~/apps/chronos is not the copy of the agent folder ~/${agent}: ${args[0]} leaves it alone`, async () => {
      const own = (sb: Sandbox) => join(sb.home, 'apps', 'chronos')
      const running = sandbox()
      chronosAt(running, own(running))
      schedule(running, own(running))
      const r = await uninstall(running, [...args], agentKit(running, agent))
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
        const x = await uninstall(sb, [...args], agentKit(sb, agent))
        expect(x.code, x.out).toBe(1)
        expect(left(sb).tick, x.out).toBe(sb !== idle)
        expect(calls(sb)).toBe('')
      }
    })
  }

  it('the scheduler of another whole Talos clone is still removed with the recorded uninstaller', async () => {
    const sb = sandbox()
    const other = join(sb.home, 'talos-2')
    chronosAt(sb, join(other, 'apps', 'chronos'))
    mkdirSync(join(other, 'kit'))
    cpSync(join(KIT, 'install.sh'), join(other, 'kit', 'install.sh'))
    cpSync(join(REPO, 'package.json'), join(other, 'package.json'))
    schedule(sb, join(other, 'apps', 'chronos'))
    record(sb, BUNDLED)
    const r = await uninstall(sb, ['--remove-chronos'])
    expect({ code: r.code, ...left(sb) }, r.out).toEqual({ code: 0, ...GONE })
  })

  it("a scheduler on a disk that is not plugged in may be the owner's own: no uninstaller at hand unloads it", async () => {
    for (const at of ['record', 'leftover']) {
      const sb = sandbox()
      schedule(sb, '/Volumes/talos-test-no-such-disk/chronos')
      if (at === 'record') record(sb, BUNDLED)
      else chronosAt(sb, join(sb.home, '.local', 'share', 'talos', 'chronos'))
      const r = await uninstall(sb, ['--remove-chronos'])
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('/Volumes/talos-test-no-such-disk/chronos')
      expect(left(sb).tick).toBe(true)
      expect(calls(sb)).toBe('')
    }
  })

  for (const from of ['the moved clone', 'the agent folder']) {
    it(`a recorded folder that is half deleted (no usable uninstall.sh, files missing) counts as gone, from ${from}`, async () => {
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
        const a = await uninstall(sb, [], kit)
        expect({ code: a.code, ...left(sb) }, a.out).toEqual({ code: 0, ...ALL })
        const b = await uninstall(sb, ['--remove-chronos'], kit)
        expect({ code: b.code, ...left(sb) }, b.out).toEqual({ code: 0, ...GONE })
      }
    })
  }

  it('a whole Chronos folder that only has no uninstall.sh is not gone: its scheduler is left alone', async () => {
    const sb = sandbox()
    const own = join(sb.home, 'mychronos')
    chronosAt(sb, own)
    rmSync(join(own, 'uninstall.sh'))
    mkdirSync(join(own, 'lib'))
    for (const f of ['install.sh', 'bin/chronos', 'lib/chronoslib.py']) writeFileSync(join(own, f), '')
    schedule(sb, own)
    record(sb, own)
    const r = await uninstall(sb, ['--remove-chronos'], agentKit(sb))
    expect(r.code, r.out).toBe(1)
    expect(r.out).toContain(own)
    expect(left(sb).tick).toBe(true)
    expect(calls(sb)).toBe('')
  })

  it('only the web page job is left, from the gone clone: removed', async () => {
    const sb = sandbox()
    const old = join(sb.home, 'old-talos', 'apps', 'chronos')
    schedule(sb, old)
    rmSync(plistOf(sb, 'tick'))
    record(sb, old)
    const kit = agentKit(sb)
    expect((await uninstall(sb, [], kit)).code).toBe(0)
    expect(existsSync(recordOf(sb))).toBe(true)
    const r = await uninstall(sb, ['--remove-chronos'], kit)
    expect({ code: r.code, ...left(sb) }, r.out).toEqual({ code: 0, ...GONE })
  })

  it('--purge-chronos with no Chronos uninstaller anywhere removes the job and says the data is still there', async () => {
    const sb = sandbox()
    const old = join(sb.home, 'old-talos', 'apps', 'chronos')
    schedule(sb, old)
    record(sb, old)
    mkdirSync(join(sb.home, '.chronos'))
    const r = await uninstall(sb, ['--purge-chronos', '--yes'], agentKit(sb))
    expect(r.code, r.out).toBe(1)
    expect(left(sb).tick).toBe(false)
    expect(existsSync(join(sb.home, '.chronos'))).toBe(true)
    expect(r.out).toContain(join(sb.home, '.chronos'))
    expect(r.out).toMatch(/not deleted/)
  })

  it('--purge-chronos from the moved clone deletes the data and the job', async () => {
    const sb = sandbox()
    const old = join(sb.home, 'old-talos', 'apps', 'chronos')
    schedule(sb, old)
    record(sb, old)
    mkdirSync(join(sb.home, '.chronos'))
    const r = await uninstall(sb, ['--purge-chronos', '--yes'])
    expect({ code: r.code, ...left(sb) }, r.out).toEqual({ code: 0, ...GONE })
    expect(existsSync(join(sb.home, '.chronos'))).toBe(false)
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

  it("the record is gone (an older uninstall.sh deleted it): --remove-chronos uses the copy in the same clone, or a clone in Documents' copy", async () => {
    for (const live of [() => BUNDLED, (sb: Sandbox) => join(sb.home, '.local', 'share', 'chronos')]) {
      const sb = sandbox()
      if (live(sb) !== BUNDLED) mkdirSync(live(sb), { recursive: true })
      schedule(sb, live(sb))
      const r = await uninstall(sb, ['--remove-chronos'])
      expect({ code: r.code, ...left(sb) }, r.out).toEqual({ code: 0, ...GONE })
    }
  })

  it('--purge-chronos after --remove-chronos still deletes the data it was asked to', async () => {
    const sb = sandbox()
    schedule(sb, BUNDLED)
    record(sb, BUNDLED)
    mkdirSync(join(sb.home, '.chronos'))
    expect((await uninstall(sb, ['--remove-chronos'])).code).toBe(0)
    expect(existsSync(join(sb.home, '.chronos'))).toBe(true)
    const r = await uninstall(sb, ['--purge-chronos', '--yes'])
    expect(r.code, r.out).toBe(0)
    expect(existsSync(join(sb.home, '.chronos'))).toBe(false)
  })

  it("a Chronos of the owner's own, never recorded, is left alone, and the message says where it is", async () => {
    const sb = sandbox()
    const own = join(sb.home, 'R&D', 'chronos')
    chronosAt(sb, own)
    schedule(sb, own.replace('&', '&amp;'))
    for (const args of [['--remove-chronos'], ['--purge-chronos', '--yes']]) {
      const r = await uninstall(sb, args)
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain(`${own}/uninstall.sh`)
      expect(left(sb).tick).toBe(true)
    }
    expect(calls(sb)).toBe('')
  })

  it('a launchd file that cannot be read says nothing about whose Chronos it is: nothing is unloaded', async () => {
    const sb = sandbox()
    writeFileSync(plistOf(sb, 'tick'), 'not a plist')
    const r = await uninstall(sb, ['--remove-chronos'])
    expect(r.code, r.out).toBe(1)
    expect(r.out).toContain(plistOf(sb, 'tick'))
    expect(left(sb).tick).toBe(true)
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

  it('with no Chronos installed the record goes at once', async () => {
    const sb = sandbox()
    record(sb, BUNDLED)
    const r = await uninstall(sb, [])
    expect(r.code, r.out).toBe(0)
    expect(existsSync(join(sb.home, '.config', 'talos'))).toBe(false)
  })
})
