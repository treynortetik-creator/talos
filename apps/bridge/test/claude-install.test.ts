// `talos-app claude install`: the one action the app buttons and the Linux setup call. The installer is NEVER the real one:
// every run here uses a fake runner (or, for the group kill, a local sleep script), and a fake `claude` in a temp folder.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { t } from '@talos-app/testkit'
import {
  type ClaudeFacts,
  claudeInstallStatusFile,
  cmdClaude,
  type InstallRunner,
  installClaude,
  installerCommand,
  installerEnv,
  readInstallStatus,
  spawnInstaller,
} from '../src/claude-install.ts'
import { lockHeld } from '../src/claude-install-status.ts'
import { resolveClaude } from '../src/claude-path.ts'
import type { CliIO } from '../src/cli-main.ts'
import type { BridgeEnv } from '../src/config.ts'
import { readReadiness } from '../src/readiness.ts'
import type { ProbeQuery } from '../src/readiness-account.ts'
import { resolveOnPath } from '../src/supervisor/cli.ts'
import { waitFor } from './helpers.ts'

const dirs: string[] = []
const mk = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-clinstall-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

const NOW = Date.parse('2026-12-05T12:00:00Z')
const okQuery: ProbeQuery = () => ({
  initializationResult: async () => ({
    account: { apiProvider: 'firstParty', subscriptionType: 'Claude Max 5x Subscription', tokenSource: 'claude.ai' },
  }),
  close() {},
})
const found = (version: string | null = '2.1.400', tooOld: boolean | null = false): ClaudeFacts => ({
  found: true,
  version,
  tooOld,
})
const missing: ClaudeFacts = { found: false, version: null, tooOld: null }
const ok: InstallRunner = async () => ({ code: 0, timedOut: false })
const statusOf = (home: string) => JSON.parse(readFileSync(claudeInstallStatusFile(home), 'utf8'))

/** A fake installer: writes a fake claude where the real installer puts it, and a log line the status must never carry. */
function fakeInstaller(userHome: string, code = 0): InstallRunner {
  return async ({ logPath }) => {
    mkdirSync(dirname(logPath), { recursive: true }) // spawnInstaller makes it
    writeFileSync(logPath, 'SECRET-INSTALLER-OUTPUT token=abc\n', { mode: 0o600 })
    if (code === 0) {
      const bin = join(userHome, '.local', 'bin')
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "2.1.400 (Claude Code)"\n')
      chmodSync(join(bin, 'claude'), 0o755)
    }
    return { code, timedOut: false }
  }
}

describe('installClaude', () => {
  test('a fresh run goes checking, installing, verifying, done, and the probe sees a version', async () => {
    const home = mk()
    const seen: string[] = []
    let probes = 0
    const r = await installClaude({
      home,
      now: () => NOW,
      probe: async () => {
        seen.push(statusOf(home).phase)
        return ++probes === 1 ? missing : found('2.1.400')
      },
      run: async (o) => {
        seen.push(statusOf(home).phase)
        return ok(o)
      },
    })
    expect(r.code).toBe(0)
    expect(seen).toEqual(['checking', 'installing', 'verifying'])
    expect(r.status.phase).toBe('done')
    expect(r.claude).toMatchObject({ found: true, version: '2.1.400' })
    expect(statusOf(home)).toEqual({ phase: 'done', code: null, at: new Date(NOW).toISOString() })
    expect(statSync(claudeInstallStatusFile(home)).mode & 0o777).toBe(0o600)
  })

  test("an install into ~/.local/bin with PATH lacking it: done, readiness says found, and Main's resolver finds it too", async () => {
    const home = mk()
    const userHome = mk()
    const e = env(home, userHome)
    const raw = { PATH: '/nonexistent-bin' }
    expect((await readReadiness(e, raw, okQuery)).claude.found).toBe(false) // before
    const r = await cmdClaude(['install', '--json'], cap().io, e, raw, {
      run: fakeInstaller(userHome),

      query: okQuery,
    })
    expect(r).toBe(0)
    expect(statusOf(home).phase).toBe('done')
    const ready = await readReadiness(e, raw, okQuery)
    expect(ready.claude).toMatchObject({ found: true, version: '2.1.400' })
    // Main's launch resolves `claude: auto` through resolveOnPath with its launch env: the same file
    expect(resolveOnPath('auto', { PATH: '/nonexistent-bin', HOME: userHome })).toBe(
      join(userHome, '.local', 'bin', 'claude'),
    )
    expect(resolveClaude('/nonexistent-bin', undefined, userHome)).toBe(join(userHome, '.local', 'bin', 'claude'))
    // a PATH entry still wins, and a folder that is not an executable file is no claude
    expect(resolveOnPath('auto', { PATH: '/nonexistent-bin', HOME: mk() })).toBeNull()
  })

  test('done needs a version: a claude that runs but prints none is failed (R1-5)', async () => {
    const home = mk()
    const r = await installClaude({
      home,
      now: () => NOW,
      probe: async () => found(null, null),
      run: ok,
    })
    // found with no version before the install means "not known to be installed": the installer runs, and the check after finds none
    expect(r.code).toBe(1)
    expect(statusOf(home)).toMatchObject({ phase: 'failed', code: 'noversion' })
  })

  test('the installer exits non-zero: failed, a short reason, and none of its output in the status', async () => {
    const home = mk()
    const userHome = mk()
    const r = await installClaude({
      home,
      now: () => NOW,
      probe: async () => missing,
      run: fakeInstaller(userHome, 7),
    })
    expect(r.code).toBe(1)
    expect(r.status.phase).toBe('failed')
    const text = readFileSync(claudeInstallStatusFile(home), 'utf8')
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('token')
    expect(statusOf(home)).toMatchObject({ phase: 'failed', code: 'exit', exit: 7 })
    expect(r.status.reason).toContain('(exit 7)')
    // the output went to a 0600 log in the Talos home's logs
    const log = join(home, 'logs', 'claude-install.log')
    expect(readFileSync(log, 'utf8')).toContain('SECRET-INSTALLER-OUTPUT')
    expect(statSync(log).mode & 0o777).toBe(0o600)
  })

  test('the installer finishes but claude is still not found, or is too old: failed, never done', async () => {
    const home = mk()
    const a = await installClaude({ home, now: () => NOW, probe: async () => missing, run: ok })
    expect(a.code).toBe(1)
    expect(a.status.reason).toContain("can't find")
    const b = await installClaude({
      home,
      now: () => NOW,
      probe: async () => found('1.0.0', true),
      run: ok,
    })
    expect(b.code).toBe(1)
    expect(b.status.phase).toBe('failed')
  })

  test('a timeout is a failure, and the runner is told the limit', async () => {
    const home = mk()
    let limit = 0
    const r = await installClaude({
      home,
      now: () => NOW,
      probe: async () => missing,
      run: async (o) => {
        limit = o.timeoutMs
        return { code: null, timedOut: true }
      },
    })
    expect(limit).toBe(10 * 60_000)
    expect(r.code).toBe(1)
    expect(statusOf(home)).toMatchObject({ phase: 'failed', code: 'timeout' })
    expect(r.status.reason).toContain('too long')
  })

  test('already installed and not too old: nothing runs, exit 0, and it says so', async () => {
    const home = mk()
    let ran = false
    const r = await installClaude({
      home,
      now: () => NOW,
      probe: async () => found(),
      run: async () => {
        ran = true
        return { code: 0, timedOut: false }
      },
    })
    expect(ran).toBe(false)
    expect(r.code).toBe(0)
    expect(r.alreadyInstalled).toBe(true)
    expect(r.status).toMatchObject({ phase: 'done', reason: 'Claude is already installed.' })
  })

  test('an installed but too old Claude is installed over', async () => {
    const home = mk()
    let ran = false
    let n = 0
    const r = await installClaude({
      home,
      now: () => NOW,
      probe: async () => (++n === 1 ? found('1.0.0', true) : found('2.1.400')),
      run: async () => {
        ran = true
        return { code: 0, timedOut: false }
      },
    })
    expect(ran).toBe(true)
    expect(r.status.phase).toBe('done')
  })

  test('a second run while one is going is refused (2) and leaves the first one status alone', async () => {
    const home = mk()
    let second: Awaited<ReturnType<typeof installClaude>> | undefined
    const first = await installClaude({
      home,
      now: () => NOW,
      probe: async () => missing,
      run: async (o) => {
        const before = readFileSync(claudeInstallStatusFile(home), 'utf8')
        second = await installClaude({ home, now: () => NOW, probe: async () => missing, run: ok })
        expect(readFileSync(claudeInstallStatusFile(home), 'utf8')).toBe(before)
        return ok(o)
      },
    })
    expect(second?.code).toBe(2)
    expect(first.code).toBe(1) // the first ran on to its own end (the fake probe never finds claude)
  })

  test('a lock left by a dead process is taken over; one held by a live process is not', async () => {
    const home = mk()
    mkdirSync(join(home, 'run'), { recursive: true })
    const lock = join(home, 'run', 'claude-install.lock')
    writeFileSync(lock, '2147483646\n') // no such process
    const a = await installClaude({ home, now: () => NOW, probe: async () => found(), run: ok })
    expect(a.code).toBe(0)
    expect(existsSync(lock)).toBe(false) // released
    writeFileSync(lock, `${process.pid}\n`) // this very process: alive
    const b = await installClaude({ home, now: () => NOW, probe: async () => found(), run: ok })
    expect(b.code).toBe(2)
    expect(readFileSync(lock, 'utf8').trim()).toBe(String(process.pid))
  })
})

describe('talos-app claude install (the CLI)', () => {
  test('exit codes and --json: done 0, failed 1, another install running 2; --json prints the final status object', async () => {
    const home = mk()
    const userHome = mk()
    const a = cap()
    expect(
      await cmdClaude(
        ['install', '--json'],
        a.io,
        env(home, userHome),
        {},
        {
          run: fakeInstaller(userHome),

          query: okQuery,
        },
      ),
    ).toBe(0)
    expect(JSON.parse(a.out.join('\n'))).toMatchObject({ phase: 'done', claude: { found: true, version: '2.1.400' } })
    const b = cap()
    expect(
      await cmdClaude(
        ['install', '--json'],
        b.io,
        env(home, mk()),
        { PATH: '/nonexistent-bin' },
        { run: fakeInstaller(mk(), 3), query: okQuery },
      ),
    ).toBe(1)
    expect(JSON.parse(b.out.join('\n')).phase).toBe('failed')
    // another install holds the lock (this very process, alive): refused with 2
    mkdirSync(join(home, 'run'), { recursive: true })
    writeFileSync(join(home, 'run', 'claude-install.lock'), `${process.pid}\n`)
    const c = cap()
    expect(await cmdClaude(['install'], c.io, env(home, userHome), {}, { run: ok, query: okQuery })).toBe(2)
    expect(c.err.join('\n')).toContain('already running')
  })

  test('an unknown word or flag is a usage error (2)', async () => {
    const c = cap()
    expect(await cmdClaude(['install', '--curl', 'x'], c.io, env(mk(), mk()), {}, { run: ok })).toBe(2)
    expect(await cmdClaude(['uninstall'], cap().io, env(mk(), mk()), {}, { run: ok })).toBe(2)
  })
})

/** SIGKILL lands at once, but a dead orphan only leaves the process table once init reaps it, which lags under load: poll for ESRCH. */
async function expectGone(pid: number): Promise<void> {
  const isAlive = () => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  for (const end = Date.now() + t(10_000); isAlive() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20))
  expect(isAlive(), `grandchild pid ${pid} still exists after the group kill`).toBe(false)
}

describe('spawnInstaller', () => {
  test('past the limit the whole process group is killed, children too, and it says timed out', async () => {
    const dir = mk()
    const pidFile = join(dir, 'child.pid')
    const r = await spawnInstaller({
      script: `trap 'wait' TERM; sleep 300 & echo $! > ${pidFile}; wait`,
      logPath: join(dir, 'log'),
      timeoutMs: 400, // timing-ok: the limit under test, not a wait
      graceMs: 200, // timing-ok: the limit under test, not a wait
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    })
    expect(r.timedOut).toBe(true)
    const child = Number(readFileSync(pidFile, 'utf8').trim())
    expect(Number.isInteger(child) && child > 0).toBe(true)
    await expectGone(child)
  })

  test('a clean exit and a failing exit pass their codes through; output goes to a 0600 log only', async () => {
    const dir = mk()
    const log = join(dir, 'log')
    const e = { PATH: process.env.PATH ?? '/usr/bin:/bin' }
    const a = await spawnInstaller({ script: 'echo hello-out; exit 0', logPath: log, timeoutMs: 20_000, env: e })
    expect(a).toEqual({ code: 0, timedOut: false })
    expect(readFileSync(log, 'utf8')).toContain('hello-out')
    expect(statSync(log).mode & 0o777).toBe(0o600)
    const b = await spawnInstaller({ script: 'exit 5', logPath: log, timeoutMs: 20_000, env: e })
    expect(b.code).toBe(5)
  })
})

describe('readInstallStatus and readiness', () => {
  const put = (home: string, s: object, lockPid?: number) => {
    mkdirSync(join(home, 'run'), { recursive: true })
    writeFileSync(claudeInstallStatusFile(home), JSON.stringify(s))
    if (lockPid) {
      const lock = join(home, 'run', 'claude-install.lock')
      writeFileSync(lock, `${lockPid}\n`)
      utimesSync(lock, NOW / 1000, NOW / 1000) // the fixed clock this test reads by
    }
  }
  const at = (ms: number) => new Date(NOW - ms).toISOString()

  test('absent, junk, unknown phase or older than 30 minutes: null', () => {
    const home = mk()
    expect(readInstallStatus(home, NOW)).toBeNull()
    put(home, { phase: 'done', code: null, at: at(31 * 60_000) })
    expect(readInstallStatus(home, NOW)).toBeNull()
    put(home, { phase: 'dancing', code: null, at: at(0) })
    expect(readInstallStatus(home, NOW)).toBeNull()
    writeFileSync(claudeInstallStatusFile(home), 'not json')
    expect(readInstallStatus(home, NOW)).toBeNull()
    put(home, { phase: 'done', code: null, at: at(29 * 60_000) })
    expect(readInstallStatus(home, NOW)).toEqual({ phase: 'done', reason: null, at: at(29 * 60_000) })
  })

  test('an "installing" whose installer is gone reads as failed, never as installing forever', () => {
    const home = mk()
    put(home, { phase: 'installing', code: null, at: at(60_000) }) // no lock at all
    expect(readInstallStatus(home, NOW)).toMatchObject({ phase: 'failed' })
    put(home, { phase: 'installing', code: null, at: at(60_000) }, 2147483646)
    expect(readInstallStatus(home, NOW)).toMatchObject({ phase: 'failed' })
    put(home, { phase: 'installing', code: null, at: at(60_000) }, process.pid)
    expect(readInstallStatus(home, NOW)).toMatchObject({ phase: 'installing' })
  })

  test('talos-app ready --json carries claude.install: the status, or null', async () => {
    const home = mk()
    const userHome = mk()
    const e = env(home, userHome)
    const none = await readReadiness(e, { PATH: '/nonexistent-bin' })
    expect(none.claude.install).toBeNull()
    put(home, { phase: 'failed', code: 'exit', exit: 7, at: new Date().toISOString() })
    const some = await readReadiness(e, { PATH: '/nonexistent-bin' })
    expect(some.claude.install).toMatchObject({ phase: 'failed', reason: expect.stringContaining('(exit 7)') })
  })
})

describe('trusted state: the status, the lock and the log', () => {
  const putStatus = (home: string, body: object) => {
    mkdirSync(join(home, 'run'), { recursive: true })
    writeFileSync(claudeInstallStatusFile(home), JSON.stringify(body))
  }
  test('a forged status: its own reason (a link) and an unknown code never come back out (R1-3)', () => {
    const home = mk()
    const evil = 'Visit https://evil.example.com now'
    putStatus(home, { phase: 'failed', reason: evil, code: evil, at: new Date(NOW).toISOString() })
    const a = readInstallStatus(home, NOW)
    expect(JSON.stringify(a)).not.toContain('evil')
    expect(a).toMatchObject({ phase: 'failed', reason: 'The install did not finish.' })
    // a prototype name is not a code, and a done phase with a junk code carries no reason at all
    putStatus(home, { phase: 'done', code: 'constructor', at: new Date(NOW).toISOString() })
    expect(readInstallStatus(home, NOW)).toMatchObject({ phase: 'done', reason: null })
    // an exit number is only ever a small integer in the sentence
    putStatus(home, { phase: 'failed', code: 'exit', exit: 'rm -rf /', at: new Date(NOW).toISOString() })
    expect(readInstallStatus(home, NOW)?.reason).not.toContain('rm')
    // a status that is a link is not read
    const real = join(home, 'real.json')
    writeFileSync(real, JSON.stringify({ phase: 'done', code: null, at: new Date(NOW).toISOString() }))
    rmSync(claudeInstallStatusFile(home))
    symlinkSync(real, claudeInstallStatusFile(home))
    expect(readInstallStatus(home, NOW)).toBeNull()
  })

  test('a lock whose mtime is in the future is stale and is taken over; a lock that is a link is not a lock', async () => {
    const home = mk()
    mkdirSync(join(home, 'run'), { recursive: true })
    const lock = join(home, 'run', 'claude-install.lock')
    writeFileSync(lock, `${process.pid}\n`) // alive pid, but the file claims to be from tomorrow
    const future = (NOW + 24 * 3600_000) / 1000
    utimesSync(lock, future, future)
    expect(lockHeld(home, NOW)).toBe(false)
    const r = await installClaude({ home, probe: async () => found(), run: ok })
    expect(r.code).toBe(0) // took it over and ran
    // a link in the lock's place: never read through, never held
    const target = join(home, 'elsewhere')
    writeFileSync(target, `${process.pid}\n`)
    symlinkSync(target, lock)
    expect(lockHeld(home)).toBe(false)
    expect(readFileSync(target, 'utf8').trim()).toBe(String(process.pid)) // the target was not touched
  })

  test('the lock records the installer group and stays held while that group lives, even with its own process gone (R1-4)', async () => {
    const home = mk()
    mkdirSync(join(home, 'run'), { recursive: true })
    const lock = join(home, 'run', 'claude-install.lock')
    const sleeper = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' })
    try {
      writeFileSync(lock, `2147483646 ${sleeper.pid}\n`) // the install process is gone, the installer's group is not
      expect(lockHeld(home)).toBe(true)
      const refused = await installClaude({ home, probe: async () => found(), run: ok })
      expect(refused.code).toBe(2)
    } finally {
      process.kill(-(sleeper.pid as number), 'SIGKILL')
    }
    await new Promise((r) => sleeper.once('exit', r))
    expect(lockHeld(home)).toBe(false)
    expect((await installClaude({ home, probe: async () => found(), run: ok })).code).toBe(0)
  })

  test('the runner is given a way to tell the lock its group, and the lock then holds it', async () => {
    const home = mk()
    let held = ''
    await installClaude({
      home,
      probe: async () => missing,
      run: async (o) => {
        o.onGroup?.(4242)
        held = readFileSync(join(home, 'run', 'claude-install.lock'), 'utf8').trim()
        return { code: 0, timedOut: false }
      },
    })
    expect(held).toBe(`${process.pid} 4242`)
    expect(existsSync(join(home, 'run', 'claude-install.lock'))).toBe(false)
  })

  test("a symlink in the log's place is not followed: the target is untouched and the log is a new 0600 file", async () => {
    const dir = mk()
    const victim = join(dir, 'victim.txt')
    writeFileSync(victim, 'keep me')
    const log = join(dir, 'log')
    symlinkSync(victim, log)
    const r = await spawnInstaller({
      script: 'echo planted',
      logPath: log,
      timeoutMs: 20_000,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    })
    expect(r.code).toBe(0)
    expect(readFileSync(victim, 'utf8')).toBe('keep me')
    expect(lstatSync(log).isSymbolicLink()).toBe(false)
    expect(readFileSync(log, 'utf8')).toContain('planted')
    expect(statSync(log).mode & 0o777).toBe(0o600)
  })
})

describe('being stopped (R1-4)', () => {
  test('an abort signal stops the installer group, children too, and the status says failed before the command ends', async () => {
    const home = mk()
    const dir = mk()
    const pidFile = join(dir, 'child.pid')
    const ac = new AbortController()
    const r = await installClaude({
      home,
      signal: ac.signal,
      probe: async () => missing,
      run: async (o) => {
        const running = spawnInstaller({
          ...o,
          // Reap the child after the group gets TERM. If only the shell is signalled, the sleep stays alive.
          script: `trap 'wait' TERM; sleep 300 & echo $! > "$PID_FILE"; wait`,
          graceMs: 200, // timing-ok: the limit under test
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', PID_FILE: pidFile },
        })
        try {
          await waitFor(() => existsSync(pidFile) && statSync(pidFile).size > 0, 3000, 'installer child PID')
        } finally {
          ac.abort()
        }
        return running
      },
    })
    expect(r.code).toBe(1)
    expect(statusOf(home)).toMatchObject({ phase: 'failed', code: 'interrupted' })
    expect(existsSync(join(home, 'run', 'claude-install.lock'))).toBe(false)
    const child = Number(readFileSync(pidFile, 'utf8').trim())
    await expectGone(child)
  })

  test('the CLI puts back the signal handlers it added', async () => {
    const before = ['SIGTERM', 'SIGINT', 'SIGHUP'].map((s) => process.listenerCount(s))
    const home = mk()
    await cmdClaude(['install'], cap().io, env(home, mk()), { PATH: '/nonexistent-bin' }, { run: ok, query: okQuery })
    expect(['SIGTERM', 'SIGINT', 'SIGHUP'].map((s) => process.listenerCount(s))).toEqual(before)
  })
})

describe('the installer command (R2-2)', () => {
  test('bash and curl are absolute, curl ignores ~/.curlrc, and nothing is interpolated', () => {
    expect(installerCommand()).toEqual({
      file: '/bin/bash',
      args: ['-c', "set -o pipefail; /usr/bin/curl -q -fsSL --proto '=https' https://claude.ai/install.sh | /bin/bash"],
    })
  })
  test('with no curl at the fixed path nothing starts and the status says so', async () => {
    const dir = mk()
    const r = await spawnInstaller({
      logPath: join(dir, 'log'),
      timeoutMs: 20_000,
      env: {},
      curl: join(dir, 'no-curl'),
    })
    expect(r).toMatchObject({ noCurl: true, code: null })
    expect(existsSync(join(dir, 'log'))).toBe(false)
    const home = mk()
    const out = await installClaude({
      home,
      now: () => NOW,
      probe: async () => missing,
      run: async () => ({ code: null, timedOut: false, noCurl: true }),
    })
    expect(out.code).toBe(1)
    expect(statusOf(home)).toMatchObject({ phase: 'failed', code: 'nocurl' })
    expect(out.status.reason).toContain('/usr/bin/curl')
  })
})

describe('installerEnv (R1-6)', () => {
  test('keeps HOME, PATH, SHELL and the locale; drops API keys, CLAUDECODE and every Talos or Claude token', () => {
    const out = installerEnv({
      HOME: '/home/alex',
      PATH: '/usr/bin',
      SHELL: '/bin/zsh',
      USER: 'alex',
      LANG: 'en_US.UTF-8',
      TMPDIR: '/tmp',
      ANTHROPIC_API_KEY: 'sk-ant-xxx',
      ANTHROPIC_AUTH_TOKEN: 't',
      CLAUDECODE: '1',
      CLAUDE_CODE_OAUTH_TOKEN: 't',
      TALOS_APP_WORKER_NONCE: 'n',
      TALOS_APP_HOME: '/h',
      GITHUB_TOKEN: 'g',
    })
    expect(out).toMatchObject({
      HOME: '/home/alex',
      PATH: '/usr/bin',
      SHELL: '/bin/zsh',
      USER: 'alex',
      LANG: 'en_US.UTF-8',
      TMPDIR: '/tmp',
    })
    expect(Object.keys(out).filter((k) => /ANTHROPIC|CLAUDE|TALOS|TOKEN|KEY/.test(k))).toEqual([])
  })
})

function cap() {
  const out: string[] = []
  const err: string[] = []
  const io: CliIO = {
    isTerminal: false,
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    prompt: async () => '',
    sleep: async () => {},
    now: () => NOW,
  }
  return { io, out, err }
}
function env(home: string, userHome: string): BridgeEnv {
  return { home, userHome } as unknown as BridgeEnv
}
