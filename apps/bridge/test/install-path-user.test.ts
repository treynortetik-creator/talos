// D54, part 2 of 2 (split from install-path.test.ts so neither file nears the runner's 300 s per-file limit): one wrapper per user,
// repairs, the hop mark, quoting, and installs with no relay. Runs the real script with a throwaway HOME, so nothing on the machine is touched.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { t } from '@talos-app/testkit'
import { tempHome, writeKit } from './helpers.ts'

// every test here runs the real install.sh (bash, bun, id, a few forks) in a synchronous spawn: the runner's 20 s default only catches a hang,
// and on a loaded machine one install alone can pass it, so the default scales with the machine like the other real-process tests
setDefaultTimeout(t(60_000))

const INSTALL = resolve(import.meta.dir, '..', 'scripts', 'install.sh')

/** A bun stand-in that execs the real bun, in a folder of our choosing (the wrapper goes next to bun). */
function fakeBunDir(writable = true, version?: string) {
  const dir = tempHome('talos-bunbin-')
  // with a version: `bun --version` says that one, and everything else runs on the real bun
  const say = version ? `[ "$1" = --version ] && { echo ${version}; exit 0; }\n` : ''
  writeFileSync(join(dir, 'bun'), `#!/bin/sh\n${say}exec ${process.execPath} "$@"\n`)
  chmodSync(join(dir, 'bun'), 0o755)
  if (!writable) chmodSync(dir, 0o555)
  return dir
}

/**
 * Runs the real script. Most tests aim the wrapper at the first PATH folder with --bin-dir (so nothing else is touched);
 * `autoPick` leaves the choice to the script, which is what the default-folder tests are about.
 * `fakeUid` puts a stub `id` first on PATH that answers `id -u` with that number (a second macOS user, without one).
 */
function install(opts: {
  home: string
  path: string
  args?: string[]
  dryRun?: boolean
  script?: string
  autoPick?: boolean
  fakeUid?: number
  /** the agent folder already has the Talos kit (the root ./install.sh put it there) */
  kit?: boolean
}) {
  const agent = tempHome('talos-agent-')
  if (opts.kit) writeKit(agent)
  const args = opts.args ?? []
  const pinned = opts.autoPick || args.includes('--bin-dir') ? [] : ['--bin-dir', opts.path.split(':')[0] as string]
  const extraEnv = opts.fakeUid === undefined ? {} : { TALOS_APP_TEST_ID: join(idStub(opts.fakeUid), 'id') }
  const r = Bun.spawnSync(
    [
      'bash',
      opts.script ?? INSTALL,
      '--agent-dir',
      agent,
      '--relay-url',
      'https://relay.example.com',
      '--home',
      join(opts.home, 'app'),
      ...(opts.dryRun ? ['--dry-run'] : []),
      ...pinned,
      ...args,
    ],
    { env: { PATH: opts.path, HOME: opts.home, SHELL: '/bin/zsh', ...extraEnv }, stdout: 'pipe', stderr: 'pipe' },
  )
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), agent }
}

/**
 * A folder holding an `id` that says `id -u` is <uid> and passes everything else to the real id. The wrapper calls
 * /usr/bin/id by absolute path (a user's PATH must not decide who they are); tests point it at this stub through
 * TALOS_APP_TEST_ID, which only tests set.
 */
function idStub(uid: number): string {
  const dir = tempHome('talos-idstub-')
  const real = Bun.which('id') ?? '/usr/bin/id'
  writeFileSync(join(dir, 'id'), `#!/bin/sh\n[ "$1" = -u ] && { echo ${uid}; exit 0; }\nexec ${real} "$@"\n`)
  chmodSync(join(dir, 'id'), 0o755)
  return dir
}

const REAL_UID = Number(new TextDecoder().decode(Bun.spawnSync(['id', '-u']).stdout).trim())

/** Runs a wrapper the way a terminal of another user would: its HOME, a stub id, a PATH that only knows these folders. */
function runAs(
  wrapper: string,
  uid: number,
  home: string,
  args: string[] = ['help'],
  extraPath = '',
  extraEnv: Record<string, string> = {},
) {
  const r = Bun.spawnSync([wrapper, ...args], {
    env: { PATH: `${extraPath}/usr/bin:/bin`, HOME: home, TALOS_APP_TEST_ID: join(idStub(uid), 'id'), ...extraEnv },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 20_000,
  })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}

describe('install.sh wrapper: one wrapper per user', () => {
  test('the default never writes next to a bun that lives outside $HOME (a machine-wide folder)', () => {
    const bin = fakeBunDir() // stands in for /opt/homebrew/bin: on PATH, writable, not inside HOME
    const home = tempHome()
    const r = install({ home, path: `${bin}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    expect(existsSync(join(bin, 'talos-app'))).toBe(false)
    expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(true)
    expect(r.out).toContain(`${join(home, '.local', 'bin')} is not on your PATH`)
  })

  test("bun's own folder is used when it is inside $HOME and on PATH", () => {
    const home = tempHome()
    const mine = join(home, 'tools', 'bin')
    mkdirSync(mine, { recursive: true })
    writeFileSync(join(mine, 'bun'), `#!/bin/sh\nexec ${process.execPath} "$@"\n`)
    chmodSync(join(mine, 'bun'), 0o755)
    const r = install({ home, path: `${mine}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    expect(existsSync(join(mine, 'talos-app'))).toBe(true)
    expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(false)
  })

  test('a bun folder only shares HOME as a name prefix is not inside HOME', () => {
    const base = tempHome()
    const home = join(base, 'alex')
    const sibling = join(base, 'alex2', 'bin') // "<home>2/bin" starts with the text of HOME but is another folder
    mkdirSync(home, { recursive: true })
    mkdirSync(sibling, { recursive: true })
    writeFileSync(join(sibling, 'bun'), `#!/bin/sh\nexec ${process.execPath} "$@"\n`)
    chmodSync(join(sibling, 'bun'), 0o755)
    const r = install({ home, path: `${sibling}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    expect(existsSync(join(sibling, 'talos-app'))).toBe(false)
    expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(true)
  })

  test('--dry-run with the default writes nothing, not even ~/.local/bin, and names the per-user folder', () => {
    const bin = fakeBunDir()
    const home = tempHome()
    const r = install({ home, path: `${bin}:/usr/bin:/bin`, autoPick: true, dryRun: true })
    expect(r.code).toBe(0)
    expect(r.out).toContain(`would put a talos-app command in ${join(home, '.local', 'bin')}/talos-app`)
    expect(existsSync(join(home, '.local'))).toBe(false)
    expect(existsSync(join(bin, 'talos-app'))).toBe(false)
  })

  test('the wrapper records the installing user id', () => {
    const bin = fakeBunDir()
    const r = install({ home: tempHome(), path: `${bin}:/usr/bin:/bin`, fakeUid: 777 })
    expect(r.code).toBe(0)
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toContain('TALOS_APP_OWNER_UID=777')
  })

  test('run by another user with no wrapper of their own: it does not run this clone, says so, exits non-zero', () => {
    const bin = fakeBunDir()
    const owner = tempHome()
    expect(install({ home: owner, path: `${bin}:/usr/bin:/bin` }).code).toBe(0)
    const other = tempHome('talos-otheruser-')
    const r = runAs(join(bin, 'talos-app'), REAL_UID + 1, other)
    expect(r.code).not.toBe(0)
    expect(r.out).not.toContain('start [--agent-dir <dir>]') // the CLI did not run
    expect(r.err).toContain("belongs to another user's Talos")
    expect(r.err).toContain('install.sh')
    expect(r.err.trim().split('\n').length).toBe(1) // one plain line
    expect(existsSync(join(other, '.config'))).toBe(false) // nothing was created in their home either
  })

  test("run by another user: it hands over to that user's own wrapper in ~/.local/bin (and ~/.bun/bin), paths with spaces and quotes", () => {
    const bin = fakeBunDir()
    expect(install({ home: tempHome(), path: `${bin}:/usr/bin:/bin` }).code).toBe(0)
    for (const sub of ['.local', '.bun']) {
      const other = tempHome(`talos-o'brien ${sub} `)
      const dir = join(other, sub, 'bin')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'talos-app'),
        '#!/bin/sh\n# talos-app-wrapper (written by apps/bridge/scripts/install.sh)\necho "second user: $*"\n',
      )
      chmodSync(join(dir, 'talos-app'), 0o755)
      const r = runAs(join(bin, 'talos-app'), REAL_UID + 1, other, ['status', 'a b'])
      expect(r.err).toBe('')
      expect(r.out.trim()).toBe('second user: status a b')
      expect(r.code).toBe(0)
    }
  })

  test("another user's ~/.local/bin/talos-app that this script did not write is never run", () => {
    const bin = fakeBunDir()
    expect(install({ home: tempHome(), path: `${bin}:/usr/bin:/bin` }).code).toBe(0)
    const other = tempHome('talos-otheruser-')
    mkdirSync(join(other, '.local', 'bin'), { recursive: true })
    writeFileSync(join(other, '.local', 'bin', 'talos-app'), '#!/bin/sh\necho foreign-ran\n')
    chmodSync(join(other, '.local', 'bin', 'talos-app'), 0o755)
    const r = runAs(join(bin, 'talos-app'), REAL_UID + 1, other)
    expect(r.out).not.toContain('foreign-ran')
    expect(r.code).not.toBe(0)
    expect(r.err).toContain("belongs to another user's Talos")
  })

  test('the same file found as "their" wrapper is not exec-ed (a wrapper in ~/.local/bin run by a user id that is not its owner)', () => {
    // two accounts that share one HOME (or a symlink): the wrapper would exec itself forever
    const home = tempHome()
    const dir = join(home, '.local', 'bin')
    const bun = fakeBunDir()
    mkdirSync(dir, { recursive: true })
    expect(install({ home, path: `${dir}:${bun}:/usr/bin:/bin`, autoPick: true }).code).toBe(0)
    const r = runAs(join(dir, 'talos-app'), REAL_UID + 1, home)
    expect(r.code).not.toBe(0) // returned at all: no loop (the spawn has a 20 s limit)
    expect(r.err).toContain("belongs to another user's Talos")
  })

  test('two wrappers in one home, both pinned to another user, do not exec each other round and round', () => {
    const bun = fakeBunDir()
    const home = tempHome('talos-usery-')
    const dirA = join(home, '.local', 'bin')
    const dirB = join(home, '.bun', 'bin')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    // both pinned to user 7001 (stale copies of someone else's wrapper); user 7002 types either one
    for (const d of [dirA, dirB])
      expect(install({ home, path: `${d}:${bun}:/usr/bin:/bin`, autoPick: true, fakeUid: 7001 }).code).toBe(0)
    for (const d of [dirA, dirB]) {
      const r = runAs(join(d, 'talos-app'), 7002, home) // A hands to B, B would hand back to A: the hop mark stops it
      expect(r.code).not.toBe(0)
      expect(r.err).toContain("belongs to another user's Talos")
    }
  })

  test('the owner still runs their own wrapper (the pin does not lock the owner out)', () => {
    const bin = fakeBunDir()
    expect(install({ home: tempHome(), path: `${bin}:/usr/bin:/bin`, fakeUid: 4242 }).code).toBe(0)
    const r = runAs(join(bin, 'talos-app'), 4242, tempHome(), ['help'], `${bin}:`)
    expect(r.code).toBe(0)
    expect(r.out).toContain('start [--agent-dir <dir>]')
  })

  test('an existing wrapper pinned to another user is left alone with a warning, even when its home matches', () => {
    const bin = fakeBunDir()
    const path = `${bin}:/usr/bin:/bin`
    const home = tempHome()
    expect(install({ home, path, fakeUid: 7001 }).code).toBe(0)
    const before = readFileSync(join(bin, 'talos-app'), 'utf8')
    const r = install({ home, path, fakeUid: 7002 })
    expect(r.code).toBe(0)
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toBe(before)
    expect(r.err).toContain("another user's")
    expect(r.out).toContain('--replace-wrapper')
    const forced = install({ home, path, fakeUid: 7002, args: ['--replace-wrapper'] })
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toContain('TALOS_APP_OWNER_UID=7002')
    expect(forced.code).toBe(0)
  })

  test('an older wrapper of ours with no user pin is rewritten with the pin when it is the target and the same install', () => {
    const bin = fakeBunDir()
    const path = `${bin}:/usr/bin:/bin`
    const home = tempHome()
    expect(install({ home, path }).code).toBe(0)
    const w = join(bin, 'talos-app')
    writeFileSync(w, readFileSync(w, 'utf8').replace(/^TALOS_APP_OWNER_UID=[\s\S]*?^unset TALOS_APP_HOP\n/m, ''))
    expect(readFileSync(w, 'utf8')).not.toContain('OWNER_UID')
    expect(install({ home, path }).code).toBe(0)
    expect(readFileSync(w, 'utf8')).toContain(`TALOS_APP_OWNER_UID=${REAL_UID}`)
  })

  test('a talos-app earlier on PATH shadows the new one: said plainly with the fix, and that file is left untouched', () => {
    const bun = fakeBunDir()
    const home = tempHome()
    const mine = join(home, '.local', 'bin')
    mkdirSync(mine, { recursive: true })
    const wide = tempHome('talos-machinewide-')
    const oldWrapper = '#!/bin/sh\n# talos-app-wrapper (written by apps/bridge/scripts/install.sh)\necho old\n'
    writeFileSync(join(wide, 'talos-app'), oldWrapper)
    chmodSync(join(wide, 'talos-app'), 0o555) // read-only, so the repair of older wrappers leaves it as it is
    const r = install({ home, path: `${wide}:${mine}:${bun}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    expect(r.out).toContain(`put a talos-app command at ${join(mine, 'talos-app')}`)
    expect(r.out).toContain(`a new terminal will run ${join(wide, 'talos-app')}`)
    expect(r.out).toContain('not the one just written')
    expect(r.out).toContain('older install') // it is one of ours from before
    expect(r.out).toContain(`export PATH="${mine}:$PATH"`) // the fix
    expect(r.out).toContain('--bin-dir')
    expect(readFileSync(join(wide, 'talos-app'), 'utf8')).toBe(oldWrapper)
  })

  test('a shadowing talos-app that is not ours is named too (and not called an older install)', () => {
    const bun = fakeBunDir()
    const home = tempHome()
    const wide = tempHome('talos-machinewide-')
    writeFileSync(join(wide, 'talos-app'), '#!/bin/sh\necho mine\n')
    chmodSync(join(wide, 'talos-app'), 0o755)
    const r = install({ home, path: `${wide}:${bun}:/usr/bin:/bin`, autoPick: true })
    expect(r.out).toContain(`a new terminal will run ${join(wide, 'talos-app')}`)
    expect(r.out).not.toContain('older install')
    expect(readFileSync(join(wide, 'talos-app'), 'utf8')).toBe('#!/bin/sh\necho mine\n')
  })

  test('no shadow note when the first talos-app on PATH is the file just written', () => {
    const bin = fakeBunDir()
    const r = install({ home: tempHome(), path: `${bin}:/usr/bin:/bin` })
    expect(r.out).not.toContain('a new terminal will run')
  })
})

describe('install.sh wrapper: repairs, hop mark, absolute id, quoting', () => {
  /** An older wrapper of ours: the same text without the user pin, as written before this change. */
  function oldWrapperIn(dir: string, home: string, bun: string): string {
    expect(install({ home, path: `${bun}:/usr/bin:/bin`, args: ['--bin-dir', dir] }).code).toBe(0)
    const w = join(dir, 'talos-app')
    const text = readFileSync(w, 'utf8')
    const start = text.indexOf('TALOS_APP_OWNER_UID=')
    const end = text.indexOf('unset TALOS_APP_HOP\n') + 'unset TALOS_APP_HOP\n'.length
    expect(start).toBeGreaterThan(0)
    writeFileSync(w, text.slice(0, start) + text.slice(end))
    chmodSync(w, 0o755)
    return readFileSync(w, 'utf8')
  }

  test('an older unpinned wrapper of ours in a machine-wide folder on PATH is pinned in place when this user owns it', () => {
    const bun = fakeBunDir()
    const wide = tempHome('talos-machinewide-')
    const home = tempHome()
    const old = oldWrapperIn(wide, home, bun)
    expect(old).not.toContain('OWNER_UID')
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    const r = install({ home, path: `${join(home, '.local', 'bin')}:${wide}:${bun}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    const now = readFileSync(join(wide, 'talos-app'), 'utf8')
    expect(now).toContain(`TALOS_APP_OWNER_UID=${REAL_UID}`)
    // BUN, home pin and cli target are exactly as they were: only the pin block was added
    for (const line of old.split('\n')) expect(now).toContain(line)
    expect(now.replace(/TALOS_APP_OWNER_UID=[\s\S]*?unset TALOS_APP_HOP\n/, '')).toBe(old)
    expect(r.out).toContain(`pinned ${join(wide, 'talos-app')} to your user id`)
    // the reported state: another user typing it no longer runs this clone
    const other = tempHome('talos-otheruser-')
    const run = runAs(join(wide, 'talos-app'), REAL_UID + 1, other)
    expect(run.code).not.toBe(0)
    expect(run.err).toContain("belongs to another user's Talos")
    expect(run.out).not.toContain('start [--agent-dir <dir>]')
  })

  test('the repair leaves alone: a file that is not ours, a read-only one, one already pinned, one inside $HOME', () => {
    const bun = fakeBunDir()
    const home = tempHome()
    const dirs = ['foreign', 'readonly', 'pinned'].map((n) => tempHome(`talos-${n}-`))
    const foreign = '#!/bin/sh\necho mine\n'
    writeFileSync(join(dirs[0] as string, 'talos-app'), foreign)
    const ro = oldWrapperIn(dirs[1] as string, home, bun)
    chmodSync(join(dirs[1] as string, 'talos-app'), 0o444)
    chmodSync(dirs[1] as string, 0o555)
    expect(
      install({ home, path: `${bun}:/usr/bin:/bin`, args: ['--bin-dir', dirs[2] as string], fakeUid: 7001 }).code,
    ).toBe(0)
    const pinned = readFileSync(join(dirs[2] as string, 'talos-app'), 'utf8')
    const inside = join(home, 'elsewhere')
    mkdirSync(inside, { recursive: true })
    const insideOld = oldWrapperIn(inside, home, bun)
    const path = `${dirs.join(':')}:${inside}:${bun}:/usr/bin:/bin`
    const r = install({ home, path, autoPick: true })
    chmodSync(dirs[1] as string, 0o755)
    expect(r.code).toBe(0)
    expect(readFileSync(join(dirs[0] as string, 'talos-app'), 'utf8')).toBe(foreign)
    expect(readFileSync(join(dirs[1] as string, 'talos-app'), 'utf8')).toBe(ro)
    expect(readFileSync(join(dirs[2] as string, 'talos-app'), 'utf8')).toBe(pinned)
    expect(readFileSync(join(inside, 'talos-app'), 'utf8')).toBe(insideOld)
    expect(r.out).not.toContain('pinned ')
  })

  test('--dry-run reports the repair and writes nothing', () => {
    const bun = fakeBunDir()
    const wide = tempHome('talos-machinewide-')
    const home = tempHome()
    const old = oldWrapperIn(wide, home, bun)
    const r = install({ home, path: `${wide}:${bun}:/usr/bin:/bin`, autoPick: true, dryRun: true })
    expect(r.code).toBe(0)
    expect(readFileSync(join(wide, 'talos-app'), 'utf8')).toBe(old)
    expect(r.out).toContain(`would pin ${join(wide, 'talos-app')} to your user id`)
  })

  test(
    'the hop mark does not leak: the owner side clears it, so a nested call that hops again works',
    () => {
      const bun = fakeBunDir()
      const homeA = tempHome('talos-usera-')
      const homeB = tempHome('talos-userb-')
      const dirA = join(homeA, '.local', 'bin')
      const dirB = join(homeB, '.local', 'bin')
      mkdirSync(dirA, { recursive: true })
      mkdirSync(dirB, { recursive: true })
      // A's wrapper is pinned to user 7001, B's own wrapper to user 7002 (the one typing)
      expect(install({ home: homeA, path: `${dirA}:${bun}:/usr/bin:/bin`, autoPick: true, fakeUid: 7001 }).code).toBe(0)
      const instB = install({ home: homeB, path: `${dirB}:${bun}:/usr/bin:/bin`, autoPick: true, fakeUid: 7002 })
      expect(instB.code).toBe(0)
      // a stand-in claude, launched by B's `start`, that records its environment and calls A's wrapper again
      const claudeDir = tempHome('talos-claude-')
      const rec = join(claudeDir, 'rec')
      writeFileSync(
        join(claudeDir, 'claude'),
        `#!/bin/sh\nenv > ${rec}.env\n'${join(dirA, 'talos-app')}' help > ${rec}.out 2> ${rec}.err\necho $? > ${rec}.code\n`,
      )
      chmodSync(join(claudeDir, 'claude'), 0o755)
      const agent = writeKit(instB.agent) // start refuses a folder without the kit
      const r = runAs(join(dirA, 'talos-app'), 7002, homeB, ['start', '--agent-dir', agent], `${bun}:${claudeDir}:`)
      expect(`${r.code} ${r.err} ${r.out}`).toMatch(/^0 /)
      expect(readFileSync(`${rec}.env`, 'utf8')).not.toContain('TALOS_APP_HOP')
      expect(readFileSync(`${rec}.code`, 'utf8').trim()).toBe('0')
      expect(readFileSync(`${rec}.out`, 'utf8')).toContain('start [--agent-dir <dir>]')
      expect(readFileSync(`${rec}.err`, 'utf8')).toBe('')
    },
    t(60_000),
  )

  test('the wrapper asks /usr/bin/id, not whatever `id` a PATH holds, who is running it', () => {
    const bin = fakeBunDir()
    expect(install({ home: tempHome(), path: `${bin}:/usr/bin:/bin` }).code).toBe(0)
    const text = readFileSync(join(bin, 'talos-app'), 'utf8')
    expect(text).toContain('/usr/bin/id')
    // a user-writable PATH with an `id` that lies must not make a stranger the owner
    const liar = tempHome('talos-liar-')
    writeFileSync(join(liar, 'id'), `#!/bin/sh\necho ${REAL_UID}\n`)
    chmodSync(join(liar, 'id'), 0o755)
    const r = Bun.spawnSync([join(bin, 'talos-app'), 'help'], {
      env: { PATH: `${liar}:/usr/bin:/bin`, HOME: tempHome(), TALOS_APP_TEST_ID: join(idStub(REAL_UID + 1), 'id') },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(r.exitCode).not.toBe(0) // the test override says "someone else"; the liar on PATH was ignored
    const direct = Bun.spawnSync([join(bin, 'talos-app'), 'help'], {
      env: { PATH: `${liar}:${bin}:/usr/bin:/bin`, HOME: tempHome() },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(direct.exitCode).toBe(0) // real id is the real owner
  })

  test('the PATH line and the --bin-dir fix are quoted for a folder with spaces, quotes and $', () => {
    const bun = fakeBunDir()
    const wide = tempHome("talos-it's $odd dir-")
    writeFileSync(join(wide, 'talos-app'), '#!/bin/sh\necho mine\n')
    chmodSync(join(wide, 'talos-app'), 0o755)
    const home = tempHome("talos-o'brien home-")
    const r = install({ home, path: `${wide}:${bun}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    const dir = join(home, '.local', 'bin')
    // the printed profile line must run as shell: write it to a profile and read it back through sh
    const m = r.out.match(/^ {2}(echo .*)$/m)
    expect(m).not.toBeNull()
    const prof = join(tempHome('talos-prof-'), 'profile')
    const sh = Bun.spawnSync(['sh', '-c', (m as RegExpMatchArray)[1]?.replace(/>> .*$/, `>> '${prof}'`) as string])
    expect(sh.exitCode).toBe(0)
    const probe = Bun.spawnSync(['sh', '-c', `. '${prof}'; printf %s "$PATH"`], { env: { PATH: '/usr/bin:/bin' } })
    expect(probe.stdout.toString().startsWith(`${dir}:`)).toBe(true)
    // --bin-dir <the shadowing folder> is printed in a form sh reads back as that one folder
    const fix = r.out.match(/--bin-dir (.*?) to write there/)
    expect(fix).not.toBeNull()
    const back = Bun.spawnSync(['sh', '-c', `printf %s ${(fix as RegExpMatchArray)[1]}`])
    expect(back.stdout.toString()).toBe(wide)
  })
})

// O11 #874: a Linux install (./install.sh --no-app) before any relay exists still leaves a working talos-app and the SDK default.
describe('install.sh with no relay yet', () => {
  function installNoRelay(home: string, bin: string) {
    const agent = tempHome('talos-agent-')
    const r = Bun.spawnSync(['bash', INSTALL, '--agent-dir', agent, '--home', join(home, 'app'), '--bin-dir', bin], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, SHELL: '/bin/zsh' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), agent }
  }

  test('talos-app resolves on PATH, config.json carries the SDK default, no key and no relay line exist', () => {
    const bin = fakeBunDir()
    const home = tempHome()
    const r = installNoRelay(home, bin)
    expect(r.code, r.err).toBe(0)
    expect(existsSync(join(bin, 'talos-app'))).toBe(true)
    const found = Bun.spawnSync(['/bin/sh', '-c', 'command -v talos-app'], { env: { PATH: `${bin}:/usr/bin:/bin` } })
    expect(found.stdout.toString().trim()).toBe(join(bin, 'talos-app'))
    const app = join(home, 'app')
    expect(JSON.parse(readFileSync(join(app, 'config.json'), 'utf8')).sdk_default).toBe(true)
    expect(existsSync(join(app, 'bridge.key'))).toBe(false)
    expect(existsSync(join(app, 'bridge.env'))).toBe(false)
    expect(existsSync(join(r.agent, '.mcp.json'))).toBe(true)
    expect(r.out).toContain('init --relay-url')
  })

  test('ready --json then shows mainRuntime sdk, and a relay added later keeps the settings and makes the key', () => {
    const bin = fakeBunDir()
    const home = tempHome()
    expect(installNoRelay(home, bin).code).toBe(0)
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TALOS_APP_HOME: join(home, 'app') }
    const ready = Bun.spawnSync([join(bin, 'talos-app'), 'ready', '--json'], { env, stdout: 'pipe', stderr: 'pipe' })
    expect(ready.exitCode, ready.stderr.toString()).toBe(0)
    expect(JSON.parse(ready.stdout.toString()).mainRuntime).toBe('sdk')
    const before = readFileSync(join(home, 'app', 'config.json'), 'utf8')
    const later = Bun.spawnSync([join(bin, 'talos-app'), 'init', '--relay-url', 'https://relay.example.com'], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(later.exitCode, later.stderr.toString()).toBe(0)
    expect(existsSync(join(home, 'app', 'bridge.key'))).toBe(true)
    expect(readFileSync(join(home, 'app', 'config.json'), 'utf8')).toBe(before)
  })
  // #1256: the Mac app's bundled bun lives in <app>.app/Contents/Helpers, inside the user's home. A wrapper written there breaks
  // the app's code seal and Main is held forever.
  describe('never writes inside an app bundle', () => {
    function bundleBun(home: string) {
      const helpers = join(home, 'Applications', 'X.app', 'Contents', 'Helpers')
      mkdirSync(helpers, { recursive: true })
      writeFileSync(join(helpers, 'bun'), `#!/bin/sh\nexec ${process.execPath} "$@"\n`)
      chmodSync(join(helpers, 'bun'), 0o755)
      return helpers
    }
    const bundleFiles = (home: string) => {
      const out: string[] = []
      const walk = (d: string) => {
        for (const n of readdirSync(d, { withFileTypes: true })) {
          const f = join(d, n.name)
          if (n.isDirectory()) walk(f)
          else out.push(f)
        }
      }
      walk(join(home, 'Applications', 'X.app'))
      return out.sort()
    }

    test('auto-picked folder: bun inside X.app/Contents/Helpers on PATH -> wrapper goes to ~/.local/bin', () => {
      const home = tempHome('talos-home-')
      const helpers = bundleBun(home)
      const before = bundleFiles(home)
      const r = install({ home, path: `${helpers}:/usr/bin:/bin`, autoPick: true })
      expect(r.code, r.err).toBe(0)
      expect(bundleFiles(home)).toEqual(before)
      expect(existsSync(join(home, 'Applications', 'X.app', 'Contents', 'Helpers', 'talos-app'))).toBe(false)
      expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(true)
    })

    test('explicit --bin-dir inside an app bundle is not used: falls back to ~/.local/bin with a warning', () => {
      const home = tempHome('talos-home-')
      const helpers = bundleBun(home)
      const before = bundleFiles(home)
      const r = install({ home, path: `${helpers}:/usr/bin:/bin`, args: ['--bin-dir', helpers] })
      expect(r.code, r.err).toBe(0)
      expect(bundleFiles(home)).toEqual(before)
      expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(true)
      expect(r.err).toContain('app bundle')
    })

    test('a link into an app bundle is refused too', () => {
      const home = tempHome('talos-home-')
      const helpers = bundleBun(home)
      const link = join(home, 'linkbin')
      symlinkSync(helpers, link)
      const before = bundleFiles(home)
      const r = install({ home, path: `${link}:/usr/bin:/bin`, args: ['--bin-dir', link] })
      expect(r.code, r.err).toBe(0)
      expect(bundleFiles(home)).toEqual(before)
      expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(true)
    })

    test('a folder that does not exist yet under a link into a bundle is refused too', () => {
      const home = tempHome('talos-home-')
      const helpers = bundleBun(home)
      const link = join(home, 'lnk')
      symlinkSync(helpers, link)
      const before = bundleFiles(home)
      const r = install({ home, path: `${fakeBunDir()}:/usr/bin:/bin`, args: ['--bin-dir', join(link, 'new', 'bin')] })
      expect(r.code, r.err).toBe(0)
      expect(bundleFiles(home)).toEqual(before)
      expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(true)
    })

    test('a folder with .app in a segment (any case) is refused too', () => {
      const home = tempHome('talos-home-')
      const odd = join(home, 'Tools.APP', 'bin')
      mkdirSync(odd, { recursive: true })
      const r = install({ home, path: `${odd}:${fakeBunDir()}:/usr/bin:/bin`, args: ['--bin-dir', odd] })
      expect(r.code, r.err).toBe(0)
      expect(existsSync(join(odd, 'talos-app'))).toBe(false)
      expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(true)
    })
  })
})
