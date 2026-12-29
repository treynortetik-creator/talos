// D54: install.sh puts a REAL `talos-app` command on PATH (a wrapper script), one per user of the Mac, never in an app bundle.
// Runs the real script with a throwaway HOME, so nothing on the developer's machine is touched. Where the script only decides about
// folders and wrappers its `bun` is a stub that answers at once (stubBunDir); what Talos itself does with the install runs on the real one.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { tempHome, writeKit } from './helpers.ts'
import { spawnLimited } from './install-spawn.ts'
import { fakeBunDir, idStub, install, REAL_UID, runAs, STUB_BUN, stubBunDir } from './install-user-kit.ts'

setDefaultTimeout(t(60_000))

describe('an install on the real CLI', () => {
  const bin = fakeBunDir()
  const home = tempHome()
  const custom = join(tempHome('talos-customhome-'), 'my app home')
  const path = `${bin}:/usr/bin:/bin`
  let done: ReturnType<typeof install> | undefined
  const installed = () => (done ??= install({ home, path, args: ['--home', custom] }))
  const run = (args: string[], env: Record<string, string> = {}, cwd?: string) =>
    spawnLimited(['talos-app', ...args], {
      ...(cwd ? { cwd } : {}),
      env: { PATH: path, HOME: home, ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    })

  test("the wrapper does not load the current folder's .env into the CLI or into the claude that `start` launches", () => {
    const { agent } = installed()
    const claudeDir = tempHome('talos-claude-') // a stand-in claude that records its environment
    const envOut = join(claudeDir, 'env.txt')
    writeFileSync(join(claudeDir, 'claude'), `#!/bin/sh\nenv > ${envOut}\n`, { mode: 0o755 })
    writeFileSync(join(agent, '.env'), 'ANTHROPIC_API_KEY=sk' + '-test-should-not-leak\nSECRET_X=hunter2\n')
    writeKit(agent) // start refuses a folder without the kit
    expect(run(['start', '--agent-dir', agent], { PATH: `${bin}:${claudeDir}:/usr/bin:/bin` }, agent).exitCode).toBe(0)
    const seen = readFileSync(envOut, 'utf8')
    expect(seen).toContain('TALOS_APP_BRIDGE=1') // the real start path ran
    expect(seen).not.toContain('ANTHROPIC_API_KEY')
    expect(seen).not.toContain('SECRET_X')
  })

  test('with no relay yet (#874): the SDK default, no key and no relay line; a relay added later keeps the settings and makes the key', () => {
    const bin = fakeBunDir()
    const home = tempHome()
    const r = install({ home, path: `${bin}:/usr/bin:/bin`, relay: false })
    expect(r.code, r.err).toBe(0)
    expect(existsSync(join(bin, 'talos-app'))).toBe(true)
    const app = join(home, 'app')
    expect(JSON.parse(readFileSync(join(app, 'config.json'), 'utf8')).sdk_default).toBe(true)
    expect(existsSync(join(app, 'bridge.key'))).toBe(false)
    expect(existsSync(join(app, 'bridge.env'))).toBe(false)
    expect(existsSync(join(r.agent, '.mcp.json'))).toBe(true)
    expect(r.out).toContain('init --relay-url')
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TALOS_APP_HOME: app }
    const before = readFileSync(join(app, 'config.json'), 'utf8')
    const later = spawnLimited([join(bin, 'talos-app'), 'init', '--relay-url', 'https://relay.example.com'], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(later.exitCode, later.stderr.toString()).toBe(0)
    expect(existsSync(join(app, 'bridge.key'))).toBe(true)
    expect(readFileSync(join(app, 'config.json'), 'utf8')).toBe(before)
  })

  test('an older Bun is refused before anything is written, with how to upgrade', () => {
    const bin = fakeBunDir(true, '1.3.11')
    const home = tempHome()
    const r = install({ home, path: `${bin}:/usr/bin:/bin`, args: ['--bin-dir', bin] })
    expect(r.code).toBe(1)
    expect(r.err).toContain('Bun 1.3.11 is older than 1.4.4, the oldest Talos supports.')
    expect(r.err).toContain('macOS or Linux (or a WSL distro you set up yourself): bun upgrade')
    expect(existsSync(join(home, 'app'))).toBe(false)
    expect(existsSync(join(r.agent, '.mcp.json'))).toBe(false)
    expect(existsSync(join(bin, 'talos-app'))).toBe(false)
  })
})

describe('install.sh wrapper: where it goes, and what it leaves alone', () => {
  test('never replaces a talos-app it did not write', () => {
    const bin = stubBunDir()
    writeFileSync(join(bin, 'talos-app'), '#!/bin/sh\necho mine\n')
    const r = install({ home: tempHome(), path: `${bin}:/usr/bin:/bin` })
    expect(r.code).toBe(0)
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toContain('echo mine')
    expect(r.out).toContain('NOT installed')
    expect(r.out).toContain('left alone')
  })

  // W1: a wrapper that already points at another TALOS_APP_HOME is somebody's real command; a test or a second checkout
  // must not repoint it silently.
  test('an existing wrapper naming a different TALOS_APP_HOME is left alone with a warning; --replace-wrapper replaces it', () => {
    const bin = stubBunDir()
    const path = `${bin}:/usr/bin:/bin`
    const first = tempHome()
    expect(install({ home: first, path }).code).toBe(0)
    const before = readFileSync(join(bin, 'talos-app'), 'utf8')
    // first install used the default-style home <first>/app, pinned because it differs from $HOME/.config/talos/app
    expect(before).toContain(join(first, 'app'))
    const second = tempHome()
    const r = install({ home: second, path })
    expect(r.code).toBe(0)
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toBe(before)
    expect(r.err).toContain('already points at a different TALOS_APP_HOME')
    expect(r.out).toContain('--replace-wrapper')
    expect(r.out).toContain('bun --no-env-file run') // the next steps name a command that exists
    // ... and that command reads THIS install's home, not the default one
    expect(r.out).toContain(`TALOS_APP_HOME='${join(second, 'app')}' bun --no-env-file run`)
    const forced = install({ home: second, path, args: ['--replace-wrapper'] })
    expect(forced.code).toBe(0)
    const after = readFileSync(join(bin, 'talos-app'), 'utf8')
    expect(after).not.toBe(before)
    expect(after).toContain(join(second, 'app'))
  })
})

describe('install.sh wrapper: one per user of the Mac', () => {
  let shared: string | undefined
  /** A folder with this user's own wrapper in it, for the tests that only run it: installed once. */
  const installed = () => {
    if (shared) return shared
    const bin = stubBunDir()
    expect(install({ home: tempHome(), path: `${bin}:/usr/bin:/bin` }).code).toBe(0)
    shared = bin
    return bin
  }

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

  test("run by another user: it hands over to that user's own wrapper in ~/.local/bin (and ~/.bun/bin), paths with spaces and quotes", () => {
    const bin = installed()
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
    const bin = installed()
    const other = tempHome('talos-otheruser-')
    mkdirSync(join(other, '.local', 'bin'), { recursive: true })
    writeFileSync(join(other, '.local', 'bin', 'talos-app'), '#!/bin/sh\necho foreign-ran\n')
    chmodSync(join(other, '.local', 'bin', 'talos-app'), 0o755)
    const r = runAs(join(bin, 'talos-app'), REAL_UID + 1, other)
    expect(r.out).not.toContain('foreign-ran')
    expect(r.code).not.toBe(0)
    expect(r.err).toContain("belongs to another user's Talos")
  })

  test('an older unpinned wrapper of ours in a machine-wide folder on PATH is pinned in place when this user owns it', () => {
    const bun = stubBunDir()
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
    const bun = stubBunDir()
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

  test('the wrapper asks /usr/bin/id, not whatever `id` a PATH holds, who is running it', () => {
    const bin = installed()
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
})

// #1256: the Mac app's bundled bun lives in <app>.app/Contents/Helpers, inside the user's home. A wrapper written there breaks
// the app's code seal and Main is held forever.
describe('never writes inside an app bundle', () => {
  function bundleBun(home: string) {
    const helpers = join(home, 'Applications', 'X.app', 'Contents', 'Helpers')
    mkdirSync(helpers, { recursive: true })
    writeFileSync(join(helpers, 'bun'), STUB_BUN)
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
})
