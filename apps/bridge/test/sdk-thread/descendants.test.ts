// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); the tracker cases follow it in shape only.
// A stop or a crash of an SDK thread leaves no stray descendant (#181). The stand-in child (a shell script) forks a grandchild that
// stays in its group, and another that leaves it (its own session, as an MCP server or a background job may); the real SDK runner
// spawns it through its own spawn option and ends it. Nothing here runs the real CLI. Only processes this test started are ever
// signalled, by pid and start time.
import { afterEach, describe, expect, it, setDefaultTimeout, spyOn } from 'bun:test'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeSdkQuery, t } from '@talos-app/testkit'
import { processStartTime } from '../../src/proc-identity.ts'
import { killRow, makeDescendantWatch, type ProcessRow } from '../../src/sdk-thread/descendants.ts'
import { systemMarkDeps } from '../../src/sdk-thread/marked.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { writeWake } from '../../src/worker/files.ts'

setDefaultTimeout(t(60_000))
const dirs: string[] = []
const mine = new Map<number, string | null>() // pid -> start time, of every process this test knows it started
const hosts: ChildProcess[] = []
const note = (pid: number) => void mine.set(pid, processStartTime(pid))
afterEach(() => {
  for (const h of hosts.splice(0)) h.kill('SIGKILL')
  for (const [pid, start] of mine) {
    if (start !== null && processStartTime(pid) === start)
      try {
        process.kill(pid, 'SIGKILL')
        process.kill(-pid, 'SIGKILL')
      } catch {
        // gone
      }
  }
  mine.clear()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
const until = async (f: () => boolean, ms = 8000) => {
  for (let i = 0; i < ms / 25 && !f(); i++) await new Promise((r) => setTimeout(r, 25))
  return f()
}
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkdesc-')))
  dirs.push(d)
  return d
}

// The child: `member` stays in its group; `escapee` (a perl that makes its own session, then execs sleep) does not. Pids go to files.
const CHILD = `
sleep 301 &
echo $! > "$1/member"
perl -MPOSIX -e 'if (fork) { wait; exit } POSIX::setsid(); open F, ">$ARGV[0]/escapee.tmp"; print F $$; close F; rename "$ARGV[0]/escapee.tmp", "$ARGV[0]/escapee"; exec "sleep", "302"' "$1" &
wait
`
const pidIn = (dir: string, name: string) =>
  existsSync(join(dir, name)) ? Number(readFileSync(join(dir, name), 'utf8')) : 0

// The folder as the runner resolves it (wantedFolder): a temp folder reached through a link (macOS's /var/folders is /private/var/folders)
// would read as a moved folder right after the start, and the runner would park the session.
const T = (id: string): WorkerThread => ({ ...FAKE_THREAD, id, cwd: realpathSync(tmpdir()), runtime: 'sdk' })
const real = {
  now: () => Date.now(),
  setTimeout: (f: () => void, ms: number) => setTimeout(f, ms),
  clearTimeout: (x: unknown) => clearTimeout(x as never),
}

function rig(dir: string) {
  const home = tmp()
  const watch = makeDescendantWatch({ pollMs: 40 })
  const sdk = fakeSdkQuery({})
  let leader = 0
  const queryFn: SdkQueryFn = (p) => {
    const spawnFn = p.options.spawnClaudeCodeProcess
    if (!spawnFn) throw new Error('the options carry no spawnClaudeCodeProcess')
    const proc = spawnFn({
      command: 'sh',
      args: [join(dir, 'child.sh'), dir],
      cwd: p.options.cwd as string,
      env: p.options.env as Record<string, string>,
      signal: new AbortController().signal,
    }) as unknown as { pid: number }
    leader = proc.pid
    note(proc.pid)
    return sdk.queryFn(p as never) as never
  }
  const w = createSdkRunner({
    home,
    sealOk: () => true,
    threads: () => [T('trip')],
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', '--settings', '/h/s.json', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: r.thread.id, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    post: async () => 'sent',
    loginEnv: () => ({ PATH: process.env.PATH ?? '/usr/bin' }),
    sessionSaved: () => false,
    newSessionId: () => crypto.randomUUID(),
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: () => {},
    clock: real,
    queryFn,
    options: { realFile: (p) => p },
    bounds: { interruptMs: 150, initMs: 400, termMs: 300, killMs: 3000, graceMs: 0 },
    proc: { watch },
  })
  writeWake(home, {
    v: 1,
    thread_id: 'trip',
    message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'],
    at: new Date().toISOString(),
    reason: 'message',
    action: 'pointer',
  })
  return { w, leader: () => leader }
}

async function started(dir: string) {
  writeFileSync(join(dir, 'child.sh'), CHILD)
  return dir
}
async function grandchildren(dir: string) {
  expect(await until(() => pidIn(dir, 'member') > 0 && pidIn(dir, 'escapee') > 0)).toBe(true)
  const m = { member: pidIn(dir, 'member'), escapee: pidIn(dir, 'escapee') }
  note(m.member)
  note(m.escapee)
  await new Promise((r) => setTimeout(r, t(200))) // a few polls: the table has listed both under the child
  return m
}

describe('a stop or a crash of an SDK thread leaves no descendant', () => {
  it('stop: the grandchild in the group and the one that left it are both gone when the stop returns', async () => {
    const dir = await started(tmp())
    const x = rig(dir)
    await x.w.runner.notify('trip')
    const g = await grandchildren(dir)
    expect(alive(g.member) && alive(g.escapee)).toBe(true)
    await x.w.runner.stop('trip')
    expect(alive(g.member)).toBe(false)
    expect(alive(g.escapee)).toBe(false)
    expect(alive(x.leader())).toBe(false)
  })
})

describe('killRow refuses what is not ours to end', () => {
  const own = { pid: 4000, pgid: 4000 }
  const row = (o: Partial<ProcessRow>): ProcessRow => ({ pid: 5000, ppid: 4001, pgid: 5000, started: 'x', ...o })
  const refused = (r: ProcessRow, o: { pid: number; pgid: number | null } = own) => {
    const k = spyOn(process, 'kill').mockImplementation((() => true) as never)
    try {
      killRow(r, o)
      return k.mock.calls
    } finally {
      k.mockRestore()
    }
  }

  it.each([
    ['pid 1', row({ pid: 1 })],
    ['pid 0', row({ pid: 0 })],
    ['this process', row({ pid: 4000 })],
    ['a process in this process’s group', row({ pid: 5000, pgid: 4000 })],
    ['a row in group 1', row({ pid: 5000, pgid: 1 })],
  ])('sends no signal for %s', (_n, r) => {
    expect(refused(r)).toEqual([])
  })
})

describe('the tracker', () => {
  const row = (pid: number, ppid: number, started = 'Mon Jan  1 00:00:00 2026', pgid = pid): ProcessRow => ({
    pid,
    ppid,
    pgid,
    started,
  })
  const killed: number[] = []
  const mk = (tables: ProcessRow[][]) =>
    makeDescendantWatch({
      read: async () => tables.shift() ?? [],
      kill: (r) => void killed.push(r.pid),
      pollMs: 1_000_000,
    })

  it('never ends a process that only has a recorded job’s pid (a reused pid has another start time)', async () => {
    killed.length = 0
    const w = mk([[row(10, 1), row(12, 10)], [row(12, 1, 'Tue Feb  2 00:00:00 2026')]])
    w.track(10)
    await w.refresh(10)
    await w.sweep(10)
    expect(killed).toEqual([])
  })

  it('a failed table read (no rows) ends nothing', async () => {
    killed.length = 0
    const w = mk([[row(10, 1), row(12, 10)], []])
    w.track(10)
    await w.refresh(10)
    await w.sweep(10)
    expect(killed).toEqual([])
  })
})

it('a Stop ends what the program started since it came up, in groups of its own too, and nothing else', async () => {
  const row = (pid: number, ppid: number, pgid: number, started = 'now'): ProcessRow => ({ pid, ppid, pgid, started })
  // 100: the program, 110: its tool server, 900 and 901: the person's own
  let rows = [row(100, 1, 100), row(110, 100, 110), row(900, 1, 900), row(901, 900, 900)]
  const watch = makeDescendantWatch({
    read: async () => rows,
    kill: (r) => {
      rows = rows.filter((x) => x.pid !== r.pid)
    },
    sleep: async () => {},
    marks: {
      ...systemMarkDeps(),
      platform: 'darwin',
      psComm: async () => ({ code: 0, stdout: '120 /x/codex-code-mode-host\n130 /bin/zsh' }),
    },
    pollMs: 1_000_000,
  })
  watch.track(100, 's')
  await watch.keep(100, 's')
  // a command with a child that leads a group of its own, that one's child, the server's own work, and the program's helper
  rows.push(row(120, 100, 100), row(111, 110, 110), row(130, 100, 130), row(131, 130, 131), row(132, 131, 131))
  rows.push(row(140, 100, 140), row(150, 100, 150))
  await watch.refresh(100, 's')
  // 140 ended and left a job in its group; 150 ended, and its number leads a stranger's group now
  rows = rows.filter((r) => r.pid !== 140 && r.pid !== 150)
  rows.push(row(141, 1, 140), row(150, 1, 150, 'later'), row(151, 1, 150))
  expect(await watch.endJobs(100, 's', /\/codex-code-mode-host$/)).toBe(true)
  expect(rows.map((r) => r.pid)).toEqual([100, 110, 900, 901, 120, 111, 150, 151])
})
