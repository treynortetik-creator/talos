// ci-requires: tmux
// (CI deals this file only to a machine that has tmux 3.2+: docs/CI-MACHINES.md, "Tools a test file needs".)
// The tmux PtyHost against a REAL tmux on a private socket (talos-test-<pid>-<n>): the owner's `talos` server and their own
// tmux are never touched. Skipped where tmux (>= 3.2) is missing.
import { afterEach, describe, expect, it } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { PtyExit, PtyLaunch } from '@talos-app/protocol'
import { testTmuxSocket } from '@talos-app/testkit'
import { groupAlive, type ProcIdentity, runTool, signalOwnGroup, systemIdentity } from '../../src/supervisor/proc.ts'
import { versionIsSupported } from '../../src/supervisor/tmux-commands.ts'
import { TmuxPtyHost } from '../../src/supervisor/tmux-host.ts'
import { isUsageLimit } from '../../src/supervisor/usage-limit.ts'

const CONF = resolve(import.meta.dir, '../../../desktop/Resources/tmux.conf')
const TMUX = spawnSync('sh', ['-c', 'command -v tmux']).stdout?.toString().trim() ?? ''
// tmux alone: the host's process identity (proc-identity.ts) reads /proc on Linux and `ps` elsewhere, so this runs on a Mac too
const haveTmux = TMUX !== '' && versionIsSupported(spawnSync(TMUX, ['-V']).stdout?.toString() ?? '')

/** The shared proc-identity helper, as the host uses it by default. */
const identity: ProcIdentity = systemIdentity

let n = 0
const hosts: TmuxPtyHost[] = []
const sockets: string[] = []
const dirs: string[] = []
afterEach(() => {
  for (const h of hosts.splice(0)) h.detach()
  for (const s of sockets.splice(0)) {
    // the host strips TMUX_TMPDIR, so its servers live under /tmp/tmux-<uid>: clean up there, whatever this shell has set
    spawnSync(TMUX, ['-L', s, 'kill-server'], { env: { PATH: process.env.PATH ?? '' } })
    rmSync(join('/tmp', `tmux-${process.getuid?.()}`, s), { force: true }) // tmux leaves the socket file behind
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function host(session = 'agent', pollMs = 100, over: Partial<ConstructorParameters<typeof TmuxPtyHost>[0]> = {}) {
  const socket = over.socket ?? testTmuxSocket(`${process.pid}-${n++}`)
  if (!sockets.includes(socket)) sockets.push(socket)
  const h = new TmuxPtyHost({
    tmux: TMUX,
    configPath: CONF,
    session,
    socket,
    identity,
    pollMs,
    baseEnv: { PATH: process.env.PATH, SUPERVISOR_SECRET: 'sup' },
    launchDir: join(dir(), 'launch'),
    // these tests drive a plain shell (no input box): the tmux plumbing is under test here, so every key may go; the usage-limit
    // test below passes keyGuard: undefined, the real guard
    keyGuard: () => true,
    ...over,
  })
  hosts.push(h)
  return { h, socket }
}

function dir(): string {
  const d = mkdtempSync(join(tmpdir(), 'talos-tmux-'))
  dirs.push(d)
  return d
}

const launch = (argv: string[], over: Partial<PtyLaunch> = {}): PtyLaunch => ({
  session: 'agent',
  argv,
  cwd: dir(),
  env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
  ...over,
})

async function until<T>(
  f: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  ms = 8_000,
): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await f()
    if (v) return v as T
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 50))
  }
}

const exited = (h: TmuxPtyHost) =>
  new Promise<PtyExit>((resolveExit) => {
    h.onExit(resolveExit)
  })

describe.skipIf(!haveTmux)('the tmux host (real tmux, private socket)', () => {
  it('starts the agent as its own process group, shows its screen, and reads typed keys', async () => {
    const { h } = host()
    const pid = await h.start(launch(['sh', '-c', 'echo ready; read line; echo "got:$line"; sleep 30']))
    expect(identity.processGroup(pid)).toBe(pid)
    expect(h.childPid()).toBe(pid)
    await until(async () => (await h.visibleRows())?.includes('ready'))
    expect(await h.send(new TextEncoder().encode('hello\r'))).toBe('sent')
    await until(async () => (await h.visibleRows())?.some((r) => r === 'got:hello'))
    expect(await h.clientActivities()).toEqual([])
    expect(await h.lastOutputAt()).toBeGreaterThan(Date.now() - 60_000)
  })
  it('the token variables never reach the pane: dropped from the launch file, whatever the environment carried', async () => {
    const { h } = host()
    const d = dir()
    const tokenFile = join(d, 'claude-oauth-token')
    writeFileSync(tokenFile, 'sk' + '-ant-oat01-launchread0000000000000000000000\n', { mode: 0o600 })
    const l = launch(['sh', '-c', 'echo "tok=[$CLAUDE_CODE_OAUTH_TOKEN] f=[$TALOS_APP_OAUTH_TOKEN_FILE]"; sleep 30'], {
      env: {
        PATH: process.env.PATH ?? '',
        TALOS_APP_OAUTH_TOKEN_FILE: tokenFile,
        CLAUDE_CODE_OAUTH_TOKEN: 'sk' + '-ant-oat01-fromtheenvironment000000000000',
      },
    })
    const body = (h as unknown as { writeLaunch(l: PtyLaunch): { file: string } }).writeLaunch(l)
    const text = readFileSync(body.file, 'utf8')
    rmSync(body.file)
    expect(text).not.toContain('launchread')
    expect(text).not.toContain('fromtheenvironment')
    expect(text).not.toMatch(/export (CLAUDE_CODE_OAUTH_TOKEN|TALOS_APP_OAUTH_TOKEN_FILE)=/)
    expect(text).not.toContain('cat --')
    await h.start(l)
    const rows = await until(async () => {
      const r = await h.visibleRows()
      return r?.some((x) => x.startsWith('tok=')) ? r : null
    })
    expect(rows.find((x) => x.startsWith('tok='))).toBe('tok=[] f=[]')
  })
  it('a group is signalled only while its leader is the process that was started (same start time, still leading)', async () => {
    const child = Bun.spawn(['sleep', '30'], { detached: true } as never)
    try {
      const pid = child.pid
      await until(() => identity.processGroup(pid) === pid)
      const started = identity.processStartTime(pid) as string
      // a reused pid: same number, another start time
      expect(signalOwnGroup({ ...identity, processStartTime: () => 'another-start' }, pid, started, 'SIGTERM')).toBe(
        false,
      )
      // a pid that left its group
      expect(signalOwnGroup({ ...identity, processGroup: () => 1 }, pid, started, 'SIGTERM')).toBe(false)
      expect(groupAlive(pid)).toBe(true)
      expect(signalOwnGroup(identity, pid, started, 'SIGTERM')).toBe(true)
      await child.exited
      expect(child.signalCode).toBe('SIGTERM')
    } finally {
      child.kill()
    }
  })
  it('no key Talos sends reaches the usage-limit screen (one of its options spends usage credits): every sender refuses', async () => {
    // the pane shows the SYNTHETIC usage-limit screen (apps/desktop/Tests/Fixtures/synthetic, built from the CLI's strings) and
    // records anything that reaches it; the cursor is on the credits option, so one Enter would spend money
    const screen = join(import.meta.dir, '../../../desktop/Tests/Fixtures/synthetic/usage-limit-cursor3.txt')
    const got = join(dir(), 'got')
    const { h } = host('agent', 100, { keyGuard: undefined }) // the real guard
    await h.start(
      launch([
        'sh',
        '-c',
        `stty -echo -icanon; cat "$0"; while :; do dd bs=1 count=1 2>/dev/null >> "$1"; done`,
        screen,
        got,
      ]),
    )
    await until(async () => {
      const r = await h.visibleRows()
      return r !== null && r.some((l) => l.includes('usage credits')) && isUsageLimit(r)
    })
    expect(await h.sendDialogKey('Enter')).toBe('refused')
    expect(await h.sendDialogKey('Down')).toBe('refused')
    expect(await h.sendEnterKey()).toBe('refused')
    expect(await h.sendText('abc')).toBe('refused')
    expect(await h.sendBackspaces(1)).toBe('refused')
    expect(await h.sendLine('hello')).toBe('refused')
    expect(await h.send(new TextEncoder().encode('3'))).toBe('refused')
    expect(await h.sendText('abc')).toBe('refused')
    expect(h.lastKeyRefusal()).toEqual({ why: 'usage_limit' }) // kept for the audit (Fable R4-3)
    await new Promise((r) => setTimeout(r, 300))
    expect(existsSync(got) ? readFileSync(got, 'utf8') : '').toBe('')
  })
  it('a pane gets exactly its own launch’s environment: not the supervisor’s, not another session’s, no marker', async () => {
    const { h, socket } = host('agent')
    const show =
      'echo "s=${MAIN_SECRET:-none} u=${SUPERVISOR_SECRET:-none} c=${CLAUDECODE:-none} o=${OWN:-none}"; sleep 30'
    const line = async (x: TmuxPtyHost) => {
      await until(async () => (await x.visibleRows())?.some((r) => r.startsWith('s=')))
      return (await x.visibleRows())?.find((r) => r.startsWith('s='))
    }
    await h.start(launch(['sh', '-c', show], { env: { PATH: process.env.PATH ?? '', MAIN_SECRET: 's1', OWN: 'a' } }))
    expect(await line(h)).toBe('s=s1 u=none c=none o=a')
    // something put a marker into the running server (a polluted process started it, or set it later)
    spawnSync(TMUX, ['-L', socket, 'set-environment', '-g', 'CLAUDECODE', '1'], {
      env: { PATH: process.env.PATH ?? '' },
    })
    const second = host('t-trip', 100, { socket }).h
    await second.start(
      launch(['sh', '-c', show], { session: 't-trip', env: { PATH: process.env.PATH ?? '', OWN: 'b' } }),
    )
    expect(await line(second)).toBe('s=none u=none c=none o=b')
    // a respawn whose launch drops a variable does not keep it from the session's last launch
    await h.restart(launch(['sh', '-c', show], { env: { PATH: process.env.PATH ?? '' } }))
    expect(await line(h)).toBe('s=none u=none c=none o=none')
  })
  it('no environment value reaches any argv, set-environment is never used, and the launch file is private and gone', async () => {
    const calls: string[][] = []
    let fileMode = -1
    const spy: typeof runTool = async (argv, env, ms) => {
      calls.push(argv)
      const file = argv[argv.length - 1] as string
      if (argv.includes('new-session') && file.endsWith('.sh')) fileMode = statSync(file).mode & 0o777
      return runTool(argv, env, ms)
    }
    const launchDir = join(dir(), 'launch')
    const { h } = host('agent', 100, { run: spy, launchDir })
    const env = { PATH: process.env.PATH ?? '', SECRET: "hunter2 it's $HOME `x`", EMPTY: '' }
    await h.start(launch(['sh', '-c', 'env | sort; sleep 30'], { env }))
    const rows = await until(async () => {
      const r = await h.visibleRows()
      return r?.some((x) => x.startsWith('SECRET=')) ? r : null
    })
    expect(rows).toContain("SECRET=hunter2 it's $HOME `x`")
    expect(rows).toContain('EMPTY=')
    // exactly the launch's names, plus what sh itself sets
    const names = rows.filter((r) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(r)).map((r) => r.split('=')[0])
    for (const n of names)
      expect(['PATH', 'SECRET', 'EMPTY', 'TERM', 'PWD', 'SHLVL', 'OLDPWD', '_']).toContain(n as string)
    expect(JSON.stringify(calls)).not.toContain('hunter2')
    expect(calls.some((a) => a.includes('set-environment'))).toBe(false)
    expect(calls.some((a) => a.includes('-e'))).toBe(false)
    expect(fileMode).toBe(0o600)
    expect(statSync(launchDir).mode & 0o777).toBe(0o700)
    await until(() => readdirSync(launchDir).length === 0) // the file removed itself
  })
})
