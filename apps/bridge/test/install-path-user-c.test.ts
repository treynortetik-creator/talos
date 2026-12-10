// D54, part 2c of the wrapper tests (split from install-path.test.ts, then in three so a loaded machine stays far from the runner's 300 s
// per-file limit): repairs, the hop mark, quoting, and installs with no relay. Runs the real script with a throwaway HOME, so nothing on the machine is touched.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { tempHome, writeKit } from './helpers.ts'
import { spawnLimited } from './install-spawn.ts'
import { fakeBunDir, INSTALL, idStub, install, REAL_UID, runAs } from './install-user-kit.ts'

// every test here runs the real install.sh (bash, bun, id, a few forks): the runner's 20 s default only catches a hang,
// and on a loaded machine one install alone can pass it, so the default scales with the machine like the other real-process tests
setDefaultTimeout(t(60_000))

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
    const r = spawnLimited([join(bin, 'talos-app'), 'help'], {
      env: { PATH: `${liar}:/usr/bin:/bin`, HOME: tempHome(), TALOS_APP_TEST_ID: join(idStub(REAL_UID + 1), 'id') },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(r.exitCode).not.toBe(0) // the test override says "someone else"; the liar on PATH was ignored
    const direct = spawnLimited([join(bin, 'talos-app'), 'help'], {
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
    const sh = spawnLimited(['sh', '-c', (m as RegExpMatchArray)[1]?.replace(/>> .*$/, `>> '${prof}'`) as string])
    expect(sh.exitCode).toBe(0)
    const probe = spawnLimited(['sh', '-c', `. '${prof}'; printf %s "$PATH"`], { env: { PATH: '/usr/bin:/bin' } })
    expect(probe.stdout.toString().startsWith(`${dir}:`)).toBe(true)
    // --bin-dir <the shadowing folder> is printed in a form sh reads back as that one folder
    const fix = r.out.match(/--bin-dir (.*?) to write there/)
    expect(fix).not.toBeNull()
    const back = spawnLimited(['sh', '-c', `printf %s ${(fix as RegExpMatchArray)[1]}`])
    expect(back.stdout.toString()).toBe(wide)
  })
})

// O11 #874: a Linux install (./install.sh --no-app) before any relay exists still leaves a working talos-app and the SDK default.
describe('install.sh with no relay yet', () => {
  function installNoRelay(home: string, bin: string) {
    const agent = tempHome('talos-agent-')
    const r = spawnLimited(['bash', INSTALL, '--agent-dir', agent, '--home', join(home, 'app'), '--bin-dir', bin], {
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
    const found = spawnLimited(['/bin/sh', '-c', 'command -v talos-app'], { env: { PATH: `${bin}:/usr/bin:/bin` } })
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
    const ready = spawnLimited([join(bin, 'talos-app'), 'ready', '--json'], { env, stdout: 'pipe', stderr: 'pipe' })
    expect(ready.exitCode, ready.stderr.toString()).toBe(0)
    expect(JSON.parse(ready.stdout.toString()).mainRuntime).toBe('sdk')
    const before = readFileSync(join(home, 'app', 'config.json'), 'utf8')
    const later = spawnLimited([join(bin, 'talos-app'), 'init', '--relay-url', 'https://relay.example.com'], {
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
