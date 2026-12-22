// Leaving Talos in kit/UNINSTALL.md's own order (#2208): ./uninstall.sh, then ./uninstall.sh --remove-chronos. The first run must not
// lose the record of where Chronos is (~/.config/talos/chronos-dir), and the second also finds this clone's own copy without it.
// A pretend HOME, and the machine's own PATH with stubs in front of it: launchctl is a recorder, never the real one, and uname says Darwin.
// mac-list: it drives the installers as a Mac (TALOS_INSTALL_OS=Darwin), so CI's Macs run it too.
// gate-reads: kit/* apps/chronos/*
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'

const REPO = resolve(__dirname, '..')
const KIT = join(REPO, 'kit')
const BUNDLED = join(REPO, 'apps', 'chronos')
type Sandbox = { home: string; bin: string; log: string; agent: string }
const recordOf = (sb: Sandbox) => join(sb.home, '.config', 'talos', 'chronos-dir')
const agentsOf = (sb: Sandbox) => join(sb.home, 'Library', 'LaunchAgents')
const tickOf = (sb: Sandbox) => join(agentsOf(sb), 'io.github.chronos.tick.plist')
const made: string[] = []
afterAll(() => {
  for (const d of made) {
    spawnSync('chmod', ['-R', 'u+w', d]) // a plugin release is read-only
    rmSync(d, { recursive: true, force: true })
  }
}, 60_000)

function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'talos-chronos-record-'))
  made.push(root)
  const sb = { home: join(root, 'home'), bin: join(root, 'bin'), log: join(root, 'calls.log'), agent: '' }
  sb.agent = join(sb.home, 'talos-agent')
  for (const d of [sb.home, sb.bin]) mkdirSync(d)
  writeFileSync(sb.log, '')
  const stub = (name: string, body: string) => {
    writeFileSync(join(sb.bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(sb.bin, name), 0o755)
  }
  stub('launchctl', `echo "launchctl $*" >> "${sb.log}"`)
  stub('plutil', 'exit 0')
  stub('uname', 'case "$1" in -m) echo arm64 ;; *) echo Darwin ;; esac')
  stub('claude', 'echo "2.1.330 (Claude Code)"')
  return sb
}
function sh(sb: Sandbox, script: string, args: string[]) {
  const r = spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${sb.bin}:${process.env.PATH}`,
      HOME: sb.home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      PYTHONDONTWRITEBYTECODE: '1',
      TALOS_INSTALL_OS: 'Darwin',
      TALOS_INSTALL_MEMSEARCH_DEFAULT: 'off', // a new agent's search downloads a venv and a model: not in tests
    },
  })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}
const uninstall = (sb: Sandbox, args: string[], kit = KIT) => sh(sb, join(kit, 'uninstall.sh'), args)
/** A real kit install with this clone's Chronos, nothing loaded. */
function installed(): Sandbox {
  const sb = sandbox()
  const i = sh(sb, join(KIT, 'install.sh'), ['--agent-dir', sb.agent, '--no-load'])
  expect(i.code, i.out).toBe(0)
  expect(existsSync(tickOf(sb)), i.out).toBe(true)
  return sb
}
/** The scheduler's launchd file as Chronos's installer writes it, naming the folder it runs from. No Talos install. */
function scheduled(runtime: string, record?: string): Sandbox {
  const sb = sandbox()
  mkdirSync(agentsOf(sb), { recursive: true })
  mkdirSync(join(sb.home, '.config', 'talos'), { recursive: true })
  const xml = runtime.replace(/&/g, '&amp;')
  writeFileSync(
    tickOf(sb),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>io.github.chronos.tick</string><key>ProgramArguments</key><array><string>/bin/bash</string><string>${xml}/bin/chronos-tick.sh</string></array></dict></plist>\n`,
  )
  if (record) writeFileSync(recordOf(sb), `${record}\n`)
  return sb
}
/** A Chronos folder whose uninstaller notes its call and exits with `code`. */
function ownChronos(sb: Sandbox, dir: string, code = 0) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'uninstall.sh'), `#!/bin/bash\necho "own-uninstall $*" >> "${sb.log}"\nexit ${code}\n`)
  chmodSync(join(dir, 'uninstall.sh'), 0o755)
}

it(
  'UNINSTALL.md step 1 in its own order: uninstall.sh, then --remove-chronos, unloads the scheduler',
  () => {
    const sb = installed()
    const a = uninstall(sb, ['--agent-dir', sb.agent])
    expect(a.code, a.out).toBe(0)
    expect(existsSync(tickOf(sb)), 'a plain uninstall keeps Chronos').toBe(true)
    expect(readFileSync(recordOf(sb), 'utf8').trim()).toBe(BUNDLED)
    expect(a.out).toContain('kept chronos-dir')
    expect(a.out).toContain('--remove-chronos')
    const b = uninstall(sb, ['--remove-chronos'])
    expect({ code: b.code, plistLeft: existsSync(tickOf(sb)) }, b.out).toEqual({ code: 0, plistLeft: false })
    expect(
      existsSync(join(sb.home, '.config', 'talos')),
      'the record goes with Chronos, and so does the empty folder',
    ).toBe(false)
  },
  scaled(300_000),
)

it(
  'control: --remove-chronos in the first command unloads it and leaves no record',
  () => {
    const sb = installed()
    const b = uninstall(sb, ['--agent-dir', sb.agent, '--remove-chronos'])
    expect(b.code, b.out).toBe(0)
    expect(existsSync(tickOf(sb))).toBe(false)
    expect(existsSync(join(sb.home, '.config', 'talos'))).toBe(false)
  },
  scaled(300_000),
)

it('a record an older uninstall.sh already deleted: --remove-chronos uses the copy in the same clone', () => {
  const sb = scheduled(BUNDLED)
  const r = uninstall(sb, ['--remove-chronos'])
  expect({ code: r.code, plistLeft: existsSync(tickOf(sb)) }, r.out).toEqual({ code: 0, plistLeft: false })
})

it('the same for a clone in Documents, whose scheduler runs from the copy in ~/.local/share/chronos', () => {
  const sb = scheduled('PLACEHOLDER')
  const live = join(sb.home, '.local', 'share', 'chronos')
  mkdirSync(live, { recursive: true })
  writeFileSync(tickOf(sb), readFileSync(tickOf(sb), 'utf8').replace('PLACEHOLDER', live))
  const r = uninstall(sb, ['--remove-chronos'])
  expect({ code: r.code, plistLeft: existsSync(tickOf(sb)) }, r.out).toEqual({ code: 0, plistLeft: false })
})

it('--purge-chronos after --remove-chronos still deletes the data it was asked to', () => {
  const sb = scheduled(BUNDLED, BUNDLED)
  mkdirSync(join(sb.home, '.chronos'))
  expect(uninstall(sb, ['--remove-chronos']).code).toBe(0)
  expect(existsSync(join(sb.home, '.chronos'))).toBe(true)
  const r = uninstall(sb, ['--purge-chronos', '--yes'])
  expect(r.code, r.out).toBe(0)
  expect(existsSync(join(sb.home, '.chronos'))).toBe(false)
})

it("a Chronos of the owner's own, never recorded, is left alone, and the message says where it is", () => {
  const sb = scheduled('PLACEHOLDER')
  const own = join(sb.home, 'R&D', 'chronos')
  ownChronos(sb, own)
  writeFileSync(tickOf(sb), readFileSync(tickOf(sb), 'utf8').replace('PLACEHOLDER', own.replace('&', '&amp;')))
  for (const args of [['--remove-chronos'], ['--purge-chronos', '--yes']]) {
    const r = uninstall(sb, args)
    expect(r.code, r.out).toBe(1)
    expect(r.out).toContain(`${own}/uninstall.sh`)
    expect(existsSync(tickOf(sb))).toBe(true)
  }
  expect(readFileSync(sb.log, 'utf8')).not.toContain('own-uninstall')
})

it('a launchd file that cannot be read says nothing about whose Chronos it is: nothing is unloaded', () => {
  const sb = scheduled(BUNDLED)
  writeFileSync(tickOf(sb), 'not a plist')
  const r = uninstall(sb, ['--remove-chronos'])
  expect(r.code, r.out).toBe(1)
  expect(r.out).toContain(tickOf(sb))
  expect(existsSync(tickOf(sb))).toBe(true)
})

it('a Chronos uninstaller that fails keeps the record, so the next run finds it again', () => {
  const sb = scheduled('/nowhere')
  const own = join(sb.home, 'mychronos')
  ownChronos(sb, own, 1)
  writeFileSync(recordOf(sb), `${own}\n`)
  const r = uninstall(sb, ['--remove-chronos'])
  expect(r.code, r.out).toBe(1)
  expect(readFileSync(recordOf(sb), 'utf8').trim()).toBe(own)
  ownChronos(sb, own)
  const again = uninstall(sb, ['--remove-chronos'])
  expect(again.code, again.out).toBe(0)
  expect(existsSync(recordOf(sb))).toBe(false)
})

it('with no Chronos installed the record goes at once, as before', () => {
  const sb = scheduled(BUNDLED, BUNDLED)
  rmSync(tickOf(sb))
  const r = uninstall(sb, [])
  expect(r.code, r.out).toBe(0)
  expect(existsSync(join(sb.home, '.config', 'talos'))).toBe(false)
})

it('a kit copy with no Chronos beside it (an agent folder) works from the kept record', () => {
  const sb = scheduled(BUNDLED, BUNDLED)
  const kit = join(sb.home, 'talos-agent')
  mkdirSync(kit)
  cpSync(join(KIT, 'uninstall.sh'), join(kit, 'uninstall.sh'))
  cpSync(join(KIT, 'scripts'), join(kit, 'scripts'), { recursive: true })
  const a = uninstall(sb, [], kit)
  expect(a.code, a.out).toBe(0)
  const b = uninstall(sb, ['--remove-chronos'], kit)
  expect({ code: b.code, plistLeft: existsSync(tickOf(sb)) }, b.out).toEqual({ code: 0, plistLeft: false })
})
