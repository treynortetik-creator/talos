// A com.talos.supervise agent on the Mac app's own home must never start a second Main beside the app's pane (#293 on #238).
// It runs the real `supervise` entry (cmdSupervise) the way the LaunchAgent does: darwin, the app's home as TALOS_APP_HOME, a PATH
// that has a tmux. That tmux is a stub which leaves a mark when anything runs it. The supervisor stops by SIGTERM, as launchd does.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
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
import { join } from 'node:path'
import { desktopJsonPath } from '../../src/app-managed.ts'
import { cmdSupervise, SUPERVISOR_FILES } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { isMacAppHome } from '../../src/supervisor/main-config.ts'

const roots: string[] = []
const saved = { platform: superviseHost.platform, path: process.env.PATH, shell: process.env.SHELL }
beforeEach(() => {
  superviseHost.platform = 'darwin'
})
afterEach(() => {
  superviseHost.platform = saved.platform
  for (const [k, v] of [
    ['PATH', saved.path],
    ['SHELL', saved.shell],
    ['TALOS_SUPERVISE_APP', undefined],
  ] as const) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function world(runtime: 'cli' | 'sdk') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sup-apphome-')))
  roots.push(root)
  const userHome = join(root, 'user')
  const home = join(userHome, '.config', 'talos', 'app')
  const agent = join(root, 'agent')
  const bin = join(root, 'bin')
  for (const d of [home, agent, bin, join(userHome, 'Library', 'Application Support', 'Talos')])
    mkdirSync(d, { recursive: true })
  writeFileSync(desktopJsonPath(userHome), JSON.stringify({ main: { runtime } }))
  writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent, claude_path: 'auto' }))
  const mark = join(root, 'tmux-was-run')
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh\necho "$@" >> '${mark}'\nexit 1\n`)
  chmodSync(join(bin, 'tmux'), 0o755)
  symlinkSync('/bin/ps', join(bin, 'ps'))
  process.env.PATH = bin
  process.env.SHELL = '/usr/bin/false' // no login shell: the PATH above is all it has
  return { home, userHome, mark }
}

/** Runs the supervisor on the home until its status file says `ready`, then stops it as launchd would. */
async function superviseUntil(w: ReturnType<typeof world>, ready: (s: Record<string, unknown>) => boolean) {
  const err: string[] = []
  const run = cmdSupervise({ home: w.home, userHome: w.userHome } as never, [], {
    out: () => {},
    err: (l: string) => err.push(l),
  } as never)
  const statusFile = join(w.home, SUPERVISOR_FILES.status)
  let status: Record<string, unknown> | undefined
  for (let i = 0; i < 100 && !status; i++) {
    await new Promise((r) => setTimeout(r, 50))
    try {
      const s = JSON.parse(readFileSync(statusFile, 'utf8'))
      if (ready(s)) status = s
    } catch {}
  }
  process.emit('SIGTERM' as never)
  const code = await run
  return { code, status, err }
}

describe('a supervise agent on the Mac app’s home', () => {
  it('the app’s home is the one the agent serves (isMacAppHome)', () => {
    const w = world('cli')
    expect(isMacAppHome(w.home, w.userHome)).toBe(true)
  })
  it('on runtime cli it starts no pane (no tmux is run) and answers with the app’s pane as Main', async () => {
    const w = world('cli')
    const r = await superviseUntil(w, (s) => s.paneRunBy === 'app')
    expect(r.status).toMatchObject({ phase: 'idle', paneRunBy: 'app' })
    expect(r.code).toBe(143) // SIGTERM nobody on file asked for: non-zero, so KeepAlive SuccessfulExit=false restarts it (#1277)
    expect(existsSync(w.mark)).toBe(false)
    expect(existsSync(join(w.home, SUPERVISOR_FILES.launchDir))).toBe(false)
  })
  it('on runtime sdk it hosts the SDK Main itself: the status is the SDK host’s own phase (held for the app’s seal), not the app’s pane', async () => {
    const w = world('sdk')
    // no sdk-host/seal-ok in the fake home, so the SDK host starts Main and the Mac gate holds it: the host's own "starting" status
    const r = await superviseUntil(w, (s) => s.phase === 'starting' && s.paneRunBy === undefined)
    expect(r.status).toBeDefined()
    expect(r.status?.phase).toBe('starting')
    expect(String(r.status?.note)).toContain('waiting for the Talos app to open') // no seal flag = the app is away (#1468)
    expect(r.status?.paneRunBy).toBeUndefined() // never the app's-pane answer ({ phase: 'idle', paneRunBy: 'app' })
    expect(r.code).toBe(143)
    expect(existsSync(w.mark)).toBe(false)
  })
  it('#1277: SIGTERM exits non-zero while the owner has stopped Main too (startup honours the stop flag, so the restart is harmless)', async () => {
    const w = world('cli')
    writeFileSync(join(w.home, SUPERVISOR_FILES.stopped), '2026-12-08T00:00:00.000Z\n')
    const r = await superviseUntil(w, (s) => s.paneRunBy === 'app')
    expect(r.code).toBe(143)
    // and the flag is still there: a stop is never cleared by a signal
    expect(existsSync(join(w.home, SUPERVISOR_FILES.stopped))).toBe(true)
  })
  it('#1277: a run says it was invoked in supervisor.log before anything can refuse it', async () => {
    const w = world('cli')
    await superviseUntil(w, (s) => s.paneRunBy === 'app')
    expect(readFileSync(join(w.home, SUPERVISOR_FILES.log), 'utf8')).toContain('supervise_invoked')
  })
})

describe('R2-1: a supervise the app installed, on a home that is no longer the app’s', () => {
  /** The world, then desktop.json moves the app to another home: `w.home` is the old one the helper still serves. */
  function moved() {
    const w = world('cli')
    const next = join(w.userHome, 'moved-home')
    mkdirSync(next, { recursive: true })
    writeFileSync(
      desktopJsonPath(w.userHome),
      JSON.stringify({ main: { runtime: 'cli' }, env: { TALOS_APP_HOME: next } }),
    )
    expect(isMacAppHome(w.home, w.userHome)).toBe(false)
    return w
  }
  const quiet = (err: string[]) => ({ out: () => {}, err: (l: string) => err.push(l) }) as never
  it('with the app’s mark it exits 0 with one app_home_moved audit line (after the supervise_invoked line): no lock, no status, no tmux run', async () => {
    const w = moved()
    process.env.TALOS_SUPERVISE_APP = '1'
    const err: string[] = []
    const code = await cmdSupervise({ home: w.home, userHome: w.userHome } as never, [], quiet(err))
    expect(code).toBe(0)
    const lines = readFileSync(join(w.home, SUPERVISOR_FILES.log), 'utf8').trim().split('\n')
    expect(lines.map((l) => JSON.parse(l).event)).toEqual(['supervise_invoked', 'app_home_moved'])
    expect(existsSync(w.mark)).toBe(false)
    expect(existsSync(join(w.home, SUPERVISOR_FILES.lock))).toBe(false)
    expect(existsSync(join(w.home, SUPERVISOR_FILES.status))).toBe(false)
    expect(existsSync(join(w.home, SUPERVISOR_FILES.launchDir))).toBe(false)
  })
  it('the mark is not the app’s home: on the app’s own home it still runs as before', async () => {
    const w = world('cli')
    process.env.TALOS_SUPERVISE_APP = '1'
    const r = await superviseUntil(w, (s) => s.paneRunBy === 'app')
    expect(r.status).toMatchObject({ phase: 'idle', paneRunBy: 'app' })
  })
})
