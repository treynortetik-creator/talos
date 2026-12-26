// D54: install.sh puts a REAL `talos-app` command on PATH (a wrapper script), one per user of the Mac, never in an app bundle.
// Runs the real script with a throwaway HOME, so nothing on the developer's machine is touched. Where the script only decides about
// folders and wrappers its `bun` is a stub that answers at once (stubBunDir); what Talos itself does with the install runs on the real one.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { t } from '@talos-app/testkit'
import { tempHome, writeKit } from './helpers.ts'
import { spawnLimited } from './install-spawn.ts'
import { fakeBunDir, INSTALL, idStub, install, REAL_UID, runAs, STUB_BUN, stubBunDir } from './install-user-kit.ts'

setDefaultTimeout(t(60_000)) // every test starts the real install.sh in a synchronous spawn: this only catches a hang
const BRIDGE_DIR = resolve(import.meta.dir, '..')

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

  test('the command runs in a new terminal and reads the folder of --home; a TALOS_APP_HOME of its own still wins', () => {
    const r = installed()
    expect(r.code, r.err).toBe(0)
    expect(statSync(join(bin, 'talos-app')).mode & 0o111).not.toBe(0)
    expect(r.out).toContain(`checked: ${join(bin, 'talos-app')} runs`)
    expect(r.out).toMatch(/BRIDGE_PUBKEY=[A-Za-z0-9_-]{43}/)
    expect(existsSync(join(home, '.claude'))).toBe(false) // the owner's own Claude Code folder is not ours
    const status = run(['status']).stdout.toString()
    expect(status).not.toContain('run talos-app init')
    expect(status).toMatch(/bridge key id: [0-9a-f]{8,}/) // the key exists only in the custom folder
    expect(run(['status'], { TALOS_APP_HOME: join(home, 'elsewhere') }).stdout.toString()).toContain(
      'run talos-app init',
    )
  })

  test('the .mcp.json entry (#118): an absolute bun, --no-env-file, --config=<bridge>/bunfig.toml, then <bridge>/src/server.ts', () => {
    const mcp = JSON.parse(readFileSync(join(installed().agent, '.mcp.json'), 'utf8')) as {
      mcpServers: { 'talos-app': { command: string; args: string[] } }
    }
    expect(isAbsolute(mcp.mcpServers['talos-app'].command)).toBe(true)
    expect(mcp.mcpServers['talos-app'].args).toEqual([
      '--no-env-file',
      `--config=${BRIDGE_DIR}/bunfig.toml`,
      `${BRIDGE_DIR}/src/server.ts`,
    ])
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
  test('the default never writes next to a bun outside $HOME (a machine-wide folder): ~/.local/bin, with the exact line to add to the shell profile', () => {
    const bin = stubBunDir() // stands in for /opt/homebrew/bin: on PATH, writable, not inside HOME
    const home = tempHome()
    const r = install({ home, path: `${bin}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    expect(existsSync(join(bin, 'talos-app'))).toBe(false)
    expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(true)
    expect(r.out).toContain(`${join(home, '.local', 'bin')} is not on your PATH`)
    expect(r.out).toContain(`echo 'export PATH="${join(home, '.local', 'bin')}:$PATH"' >> ${join(home, '.zshrc')}`)
  })

  test("bun's own folder is used when it is inside $HOME and on PATH", () => {
    const home = tempHome()
    const mine = join(home, 'tools', 'bin')
    mkdirSync(mine, { recursive: true })
    writeFileSync(join(mine, 'bun'), STUB_BUN)
    chmodSync(join(mine, 'bun'), 0o755)
    const r = install({ home, path: `${mine}:/usr/bin:/bin`, autoPick: true })
    expect(r.code).toBe(0)
    expect(existsSync(join(mine, 'talos-app'))).toBe(true)
    expect(existsSync(join(home, '.local', 'bin', 'talos-app'))).toBe(false)
  })

  test('never replaces a talos-app it did not write', () => {
    const bin = stubBunDir()
    writeFileSync(join(bin, 'talos-app'), '#!/bin/sh\necho mine\n')
    const r = install({ home: tempHome(), path: `${bin}:/usr/bin:/bin` })
    expect(r.code).toBe(0)
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toContain('echo mine')
    expect(r.out).toContain('NOT installed')
    expect(r.out).toContain('left alone')
  })

  test('running it again rewrites its own wrapper (idempotent)', () => {
    const bin = stubBunDir()
    const home = tempHome()
    expect(install({ home, path: `${bin}:/usr/bin:/bin` }).code).toBe(0)
    const first = readFileSync(join(bin, 'talos-app'), 'utf8')
    const r = install({ home, path: `${bin}:/usr/bin:/bin` })
    expect(r.code).toBe(0)
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toBe(first)
  })

  test('a relay port outside 1 to 65535 is refused with nothing planned or written, in a dry run and a real one', () => {
    const home = tempHome('talos-fakehome-')
    const bin = stubBunDir()
    const path = `${bin}:/usr/bin:/bin`
    for (const url of ['https://relay.example.com:65536', 'https://relay.example.com:0/'])
      for (const dryRun of [true, false]) {
        const r = install({ home, path, dryRun, kit: true, args: ['--relay-url', url] })
        expect(r.code, `${url} ${r.out}`).toBe(2)
        expect(r.err).toContain('from 1 to 65535')
        expect(r.out).toBe('')
        expect(existsSync(join(home, 'app'))).toBe(false)
        expect(existsSync(join(bin, 'talos-app'))).toBe(false)
      }
    for (const url of ['https://relay.example.com:65535', 'http://[::1]']) {
      const r = install({ home, path, dryRun: true, kit: true, args: ['--relay-url', url] })
      expect(r.code, `${url} ${r.err}`).toBe(0)
      expect(r.out).toContain(`would set TALOS_APP_RELAY_URL=${url} in `)
    }
  })

  test('--dry-run writes nothing and names the folder; --bin-dir picks it', () => {
    const bin = stubBunDir()
    const other = tempHome('talos-other-')
    const home = tempHome()
    const dry = install({ home, path: `${bin}:/usr/bin:/bin`, dryRun: true })
    expect(dry.code).toBe(0)
    expect(dry.out).toContain(`would put a talos-app command in ${bin}/talos-app`)
    expect(existsSync(join(bin, 'talos-app'))).toBe(false)
    const r = install({ home, path: `${bin}:/usr/bin:/bin`, args: ['--bin-dir', other] })
    expect(r.code).toBe(0)
    expect(existsSync(join(other, 'talos-app'))).toBe(true)
    expect(r.out).toContain(`${other} is not on your PATH`)
  })

  test('a folder name with an apostrophe still gives a working wrapper', () => {
    const base = tempHome("talos-o'brien-")
    const bin = join(base, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'bun'), STUB_BUN)
    chmodSync(join(bin, 'bun'), 0o755)
    const home = tempHome()
    const r = install({ home, path: `${bin}:/usr/bin:/bin` })
    expect(r.code).toBe(0)
    expect(r.err).not.toContain('did not run')
    expect(r.out).toContain(`checked: ${join(bin, 'talos-app')} runs`)
    const run = spawnLimited([join(bin, 'talos-app'), 'help'], {
      env: { PATH: '/usr/bin:/bin', HOME: home },
      stdout: 'pipe',
    })
    expect(run.exitCode).toBe(0)
  })

  test('the Next steps start a folder without the Talos kit with --no-kit, and a kit folder without it', () => {
    const bin = stubBunDir()
    const plain = install({ home: tempHome(), path: `${bin}:/usr/bin:/bin` })
    expect(plain.code).toBe(0)
    expect(plain.out).toContain(`start --agent-dir ${plain.agent} --no-kit -- <your existing claude flags>`)
    const kit = install({ home: tempHome(), path: `${bin}:/usr/bin:/bin`, kit: true })
    expect(kit.code).toBe(0)
    expect(kit.out).toContain(`start --agent-dir ${kit.agent} -- <your existing claude flags>`)
  })

  test('an unwritable --bin-dir does not abort: the rest of the install and the Next steps still print', () => {
    const bin = stubBunDir()
    const ro = tempHome('talos-ro-')
    chmodSync(ro, 0o555)
    const r = install({ home: tempHome(), path: `${bin}:/usr/bin:/bin`, args: ['--bin-dir', ro] })
    chmodSync(ro, 0o755)
    expect(r.code).toBe(0)
    expect(r.out).toContain('NOT installed: could not write')
    expect(r.out).toContain('Next:')
    expect(r.out).toContain('BRIDGE_PUBKEY')
    // with no wrapper, the steps name a command that exists
    expect(r.out).toContain('bun --no-env-file run')
    expect(r.err).not.toContain('Permission denied')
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

  // A second checkout (another path) with the SAME home must not repoint the command either.
  test('a second checkout with the same home is left alone while the first still exists; a deleted first one is replaced', () => {
    const bin = stubBunDir()
    const path = `${bin}:/usr/bin:/bin`
    const home = tempHome()
    expect(install({ home, path }).code).toBe(0)
    const before = readFileSync(join(bin, 'talos-app'), 'utf8')
    const clone = tempHome('talos clone-') // a space: the printed commands must still paste as they are
    const agent = tempHome('talos agent-')
    mkdirSync(join(clone, 'scripts'))
    copyFileSync(INSTALL, join(clone, 'scripts', 'install.sh'))
    for (const n of ['src', 'node_modules', 'package.json']) symlinkSync(join(BRIDGE_DIR, n), join(clone, n))
    const r = install({ home, path, script: join(clone, 'scripts', 'install.sh'), args: ['--agent-dir', agent] })
    const cli = `run '${join(clone, 'src', 'cli.ts')}'`
    for (const s of [`${cli} <command>`, `${cli} start --agent-dir '${agent}'`, `doctor --agent-dir '${agent}',`])
      expect(r.out).toContain(s)
    expect(r.code).toBe(0)
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toBe(before)
    expect(r.err).toContain('different checkout')
    expect(r.out).toContain('--replace-wrapper')
    // the checkout the wrapper names is gone: a broken command is worth replacing
    const gone = tempHome('talos-gone-')
    const stale = before.replace(BRIDGE_DIR, join(gone, 'deleted-checkout'))
    writeFileSync(join(bin, 'talos-app'), stale)
    const fixed = install({ home, path })
    expect(fixed.code).toBe(0)
    expect(readFileSync(join(bin, 'talos-app'), 'utf8')).toBe(before)
  })

  // A run with a fake HOME and no --home: the default home of THAT HOME is not the real account's default.
  test('a wrapper that pins no home is not mistaken for a fake HOME default', () => {
    const bin = stubBunDir()
    const path = `${bin}:/usr/bin:/bin`
    const fake = tempHome()
    expect(install({ home: fake, path }).code).toBe(0)
    const w = join(bin, 'talos-app')
    // an unpinned wrapper means "the account's real ~/.config/talos/app"
    writeFileSync(
      w,
      readFileSync(w, 'utf8')
        .replace(/^\[ -n .*TALOS_APP_HOME=.*\n/m, '')
        .replace(/^export TALOS_APP_HOME\n/m, ''),
    )
    const agent = tempHome('talos-agent-')
    const r = spawnLimited(
      ['bash', INSTALL, '--agent-dir', agent, '--relay-url', 'https://relay.example.com', '--bin-dir', bin],
      {
        env: { PATH: path, HOME: fake, SHELL: '/bin/zsh' },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    expect(r.exitCode).toBe(0)
    expect(r.stderr.toString()).toContain('already points at a different TALOS_APP_HOME')
  })

  test('a talos-app earlier on PATH shadows the new one: said plainly with the fix, and that file is left untouched', () => {
    const bun = stubBunDir()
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

  test('the PATH line and the --bin-dir fix are quoted for a folder with spaces, quotes and $', () => {
    const bun = stubBunDir()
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

  test('run by another user with no wrapper of their own: it does not run this clone, says so, exits non-zero', () => {
    const bin = installed()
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

  test('two wrappers in one home, both pinned to another user, do not exec each other round and round', () => {
    const bun = stubBunDir()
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
    const bin = stubBunDir()
    expect(install({ home: tempHome(), path: `${bin}:/usr/bin:/bin`, fakeUid: 4242 }).code).toBe(0)
    const r = runAs(join(bin, 'talos-app'), 4242, tempHome(), ['help'], `${bin}:`)
    expect(r.code).toBe(0)
    expect(r.out).toContain('start [--agent-dir <dir>]')
  })

  test('an existing wrapper pinned to another user is left alone with a warning, even when its home matches', () => {
    const bin = stubBunDir()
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
    const bin = stubBunDir()
    const path = `${bin}:/usr/bin:/bin`
    const home = tempHome()
    expect(install({ home, path }).code).toBe(0)
    const w = join(bin, 'talos-app')
    writeFileSync(w, readFileSync(w, 'utf8').replace(/^TALOS_APP_OWNER_UID=[\s\S]*?^unset TALOS_APP_HOP\n/m, ''))
    expect(readFileSync(w, 'utf8')).not.toContain('OWNER_UID')
    expect(install({ home, path }).code).toBe(0)
    expect(readFileSync(w, 'utf8')).toContain(`TALOS_APP_OWNER_UID=${REAL_UID}`)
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

  test(
    'the hop mark does not leak: the owner side clears it, so a nested call that hops again works',
    () => {
      const bun = stubBunDir()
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
})
