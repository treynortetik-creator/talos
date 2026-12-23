// The supervisor starts (a Mac restart, an update) and Main's Claude hangs while it loads. A restart asked for then is acted on at once,
// not left until the start gives up (15 minutes) and thrown away as stale. The real `supervise` entry point and the real SDK, with a
// fake `claude` that never answers. No network, no tmux.
import { afterEach, beforeEach, expect, it } from 'bun:test'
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
import { t, waitFor } from '@talos-app/testkit'
import { AGENT_REQUEST_FILE, writeAgentRequest } from '../../src/agent-recover.ts'
import { cmdSupervise, SUPERVISOR_FILES } from '../../src/supervisor/cli.ts'
import { replaceControl } from '../../src/supervisor/control-file.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'

const saved = {
  platform: superviseHost.platform,
  path: process.env.PATH,
  shell: process.env.SHELL,
  sdk: process.env.CLAUDE_AGENT_SDK_VERSION,
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const put = (key: string, v: string | undefined) => {
  if (v === undefined) delete process.env[key]
  else process.env[key] = v
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
let end: () => Promise<void> = async () => {}
beforeEach(() => {
  superviseHost.platform = 'linux'
})
afterEach(async () => {
  await end()
  superviseHost.platform = saved.platform
  put('PATH', saved.path)
  put('SHELL', saved.shell)
  put('CLAUDE_AGENT_SDK_VERSION', saved.sdk)
})

/** A running supervisor whose Main hangs in its first start. */
async function hanging() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sup-hang-')))
  const home = join(root, 'app')
  const userHome = join(root, 'user')
  const agent = join(root, 'agent')
  const bin = join(root, 'bin')
  for (const d of [home, userHome, agent, bin]) mkdirSync(d, { recursive: true })
  symlinkSync('/bin/ps', join(bin, 'ps'))
  symlinkSync('/bin/sleep', join(bin, 'sleep')) // the bridge's look at `ps eww` starts one (claude-env.ts)
  const pidFile = join(root, 'claude.pids')
  // `agents --json` answers; the SDK's own start never answers initialize. Every start adds its pid.
  const claude = join(bin, 'claude')
  writeFileSync(
    claude,
    `#!/bin/sh\ncase "$1" in agents) echo '[]'; exit 0;; esac\necho $$ >> ${pidFile}\nexec /bin/sleep 300\n`,
  )
  chmodSync(claude, 0o755)
  writeFileSync(
    join(home, SUPERVISOR_FILES.config),
    JSON.stringify({ agent_dir: agent, claude_path: claude, main: { runtime: 'sdk' } }),
  )
  process.env.PATH = bin
  process.env.SHELL = '/usr/bin/false'
  const pids = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : [])
  const log = () =>
    existsSync(join(home, SUPERVISOR_FILES.log))
      ? readFileSync(join(home, SUPERVISOR_FILES.log), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { event: string; why?: string })
      : []
  const before = process.listenerCount('SIGTERM')
  let ended: number | null = null
  const run = cmdSupervise({ home, userHome } as never, [], { out: () => {}, err: () => {} } as never)
  void run.then((c) => {
    ended = c
  })
  end = async () => {
    end = async () => {}
    // a first start that still hangs ends once its Claude is gone; only then does the supervisor listen for a signal
    if (process.listenerCount('SIGTERM') <= before) for (const p of pids()) if (alive(p)) process.kill(p, 'SIGKILL')
    await waitFor(() => ended !== null || process.listenerCount('SIGTERM') > before, 20_000, 'the first start ended')
    if (ended === null) process.emit('SIGTERM')
    await run
    for (const p of pids()) if (alive(p)) process.kill(p, 'SIGKILL')
    rmSync(root, { recursive: true, force: true })
  }
  await waitFor(() => pids().length === 1 || ended !== null, 20_000, 'Main hangs in its first start')
  expect(ended).toBeNull()
  const untaken = () => existsSync(join(home, AGENT_REQUEST_FILE))
  return {
    home,
    pids,
    running: () => pids().filter(alive),
    untaken,
    taken: () => waitFor(() => !untaken(), 8_000, 'the request is taken while the start hangs'),
    /** The audit lines about requests. */
    said: () =>
      log()
        .filter((e) => e.event.startsWith('agent_request'))
        .map((e) => (e.why ? `${e.event}: ${e.why}` : e.event)),
    events: () => log().map((e) => e.event),
    ended: () => ended,
  }
}
const ID = (n: number) => `01JFKZ00000000000000000Z${String(n).padStart(2, '0')}`

it(
  'a restart ends the hanging start and begins one new one; a second tap, or the same one again, does not restart twice',
  async () => {
    const s = await hanging()
    const first = s.pids()[0] as number
    writeAgentRequest(s.home, ID(1), Date.now()) // what the bridge writes for the phone's tap
    await s.taken()
    await waitFor(() => s.pids().length === 2, 15_000, 'Main starts again')
    expect(alive(first)).toBe(false)
    writeAgentRequest(s.home, ID(1), Date.now())
    await s.taken()
    writeAgentRequest(s.home, ID(2), Date.now())
    await s.taken()
    await waitFor(() => s.said().length === 3, 5_000, 'both are answered')
    expect(s.said()).toEqual([
      'agent_request',
      'agent_request_ignored: stale, repeated, or from before this start',
      'agent_request_refused: too_soon',
    ])
    await sleep(t(2_500)) // two more turns of the loop
    expect(s.pids()).toHaveLength(2)
    expect(s.running()).toHaveLength(1)
  },
  t(100_000),
)

it(
  'the owner’s Stop right after the tap wins, and a later request does not undo it',
  async () => {
    const s = await hanging()
    writeAgentRequest(s.home, ID(3), Date.now())
    await s.taken()
    expect(await replaceControl(s.home, 'stop', Date.now())).toBe('queued')
    await waitFor(() => existsSync(join(s.home, SUPERVISOR_FILES.stopped)), 10_000, 'the Stop is taken')
    await waitFor(() => s.running().length === 0, 15_000, 'no Claude runs')
    writeAgentRequest(s.home, ID(4), Date.now())
    await s.taken()
    await waitFor(() => s.said().includes('agent_request_refused: owner_stopped'), 5_000, 'it is refused')
    await sleep(t(2_500))
    expect(s.running()).toEqual([])
  },
  t(100_000),
)

it(
  'a request from before this supervisor started does not end the start',
  async () => {
    const s = await hanging()
    writeAgentRequest(s.home, ID(6), Date.now() - 120_000)
    await s.taken()
    await waitFor(() => s.said().length === 1, 5_000, 'it is dropped')
    expect(s.said()[0]).toStartWith('agent_request_ignored')
    await sleep(t(2_500))
    expect(s.pids()).toHaveLength(1)
    expect(s.running()).toHaveLength(1)
  },
  t(100_000),
)
