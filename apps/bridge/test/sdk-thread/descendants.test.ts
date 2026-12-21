// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); the tracker cases follow it in shape only.
// A stop or a crash of an SDK thread leaves no stray descendant (#181). The stand-in child (a shell script) forks a grandchild that
// stays in its group, and another that leaves it (its own session, as an MCP server or a background job may); the real SDK runner
// spawns it through its own spawn option and ends it. Nothing here runs the real CLI. Only processes this test started are ever
// signalled, by pid and start time.
import { afterEach, describe, expect, it, setDefaultTimeout, spyOn } from 'bun:test'
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeSdkQuery, t } from '@talos-app/testkit'
import { processStartTime } from '../../src/proc-identity.ts'
import { killRow, makeDescendantWatch, type ProcessRow, parseProcessTable } from '../../src/sdk-thread/descendants.ts'
import { stopGroup } from '../../src/sdk-thread/group.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { spawnDetached } from '../../src/sdk-thread/spawn.ts'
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

  it('crash: the child dies on its own (SIGKILL by pid) and its grandchildren are ended too', async () => {
    const dir = await started(tmp())
    const x = rig(dir)
    await x.w.runner.notify('trip')
    const g = await grandchildren(dir)
    process.kill(x.leader(), 'SIGKILL') // the child this test started
    expect(await until(() => !alive(g.member) && !alive(g.escapee))).toBe(true)
  })

  it('the bridge itself crashes (SIGKILL): the child and the grandchild in its group end without anyone asking', async () => {
    const dir = await started(tmp())
    const host = spawn('bun', [join(import.meta.dir, 'descendants-host.ts'), join(dir, 'child.sh'), dir], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    hosts.push(host)
    const leader = await new Promise<number>((res) =>
      host.stdout?.once('data', (b: Buffer) => res(Number(String(b).trim()))),
    )
    note(leader)
    expect(await until(() => pidIn(dir, 'member') > 0 && pidIn(dir, 'escapee') > 0)).toBe(true)
    const member = pidIn(dir, 'member')
    note(member)
    note(pidIn(dir, 'escapee')) // out of the group, so the watcher does not reach it: this test ends it itself
    expect(alive(leader) && alive(member)).toBe(true)
    host.kill('SIGKILL')
    expect(await until(() => !alive(leader) && !alive(member), 15_000)).toBe(true)
  })
})

describe('the child’s start and end', () => {
  const hostRun = (dir: string, mode: string | undefined, env: Record<string, string> = {}) => {
    const host = spawn(
      'bun',
      [join(import.meta.dir, 'descendants-host.ts'), join(dir, 'child.sh'), dir, ...(mode ? [mode] : [])],
      {
        stdio: ['ignore', 'pipe', 'inherit'],
        env: { ...process.env, ...env },
      },
    )
    hosts.push(host)
    let out = ''
    host.stdout?.on('data', (b: Buffer) => {
      out += String(b)
    })
    const exited = new Promise<number | null>((res) => host.once('exit', (c) => res(c)))
    return { host, out: () => out, exited }
  }

  it('a child killed in the turn it was spawned does not crash the host (the gate write meets a closed pipe)', async () => {
    const dir = await started(tmp())
    const h = hostRun(dir, 'killnow')
    expect(await h.exited).toBe(0)
    expect(h.out()).toContain('alive')
    const pid = Number(h.out().split('\n')[0])
    expect(await until(() => !alive(pid))).toBe(true)
  })

  it('an exported shell function named kill does not take over the watcher (BASH_FUNC_ is not passed on)', async () => {
    const dir = await started(tmp())
    const h = hostRun(dir, undefined, { 'BASH_FUNC_kill%%': '() { :; }', 'BASH_FUNC_cd%%': '() { return 1; }' })
    await until(() => h.out().includes('\n'))
    const leader = Number(h.out().trim())
    note(leader)
    expect(await until(() => pidIn(dir, 'member') > 0 && pidIn(dir, 'escapee') > 0)).toBe(true)
    note(pidIn(dir, 'member'))
    note(pidIn(dir, 'escapee'))
    h.host.kill('SIGKILL')
    expect(await until(() => !alive(leader) && !alive(pidIn(dir, 'member')), 15_000)).toBe(true)
  })

  it('when the child ends by itself, what it left in its group gets SIGTERM first and SIGKILL only after the wait', async () => {
    const dir = tmp()
    writeFileSync(
      join(dir, 'child.sh'),
      [
        `sh -c 'trap "echo t > \\"$1/termed\\"; exit 0" TERM; echo $$ > "$1/graceful"; n=0; while [ $n -lt 3000 ]; do sleep 0.1; n=$((n + 1)); done' _ "$1" &`,
        `sh -c 'trap "" TERM; echo $$ > "$1/stubborn"; n=0; while [ $n -lt 3000 ]; do sleep 0.1; n=$((n + 1)); done' _ "$1" &`,
        'n=0; while [ $n -lt 400 ] && { [ ! -s "$1/stubborn" ] || [ ! -s "$1/graceful" ]; }; do sleep 0.05; n=$((n + 1)); done',
        'exit 0',
      ].join('\n'),
    )
    const termMs = t(1500)
    const s = spawnDetached(
      {
        command: 'sh',
        args: [join(dir, 'child.sh'), dir],
        cwd: dir,
        env: process.env as Record<string, string>,
        signal: new AbortController().signal,
      },
      { watch: makeDescendantWatch({ pollMs: 40 }), termMs },
    )
    note(s.pid as number)
    expect(await until(() => pidIn(dir, 'stubborn') > 0 && pidIn(dir, 'graceful') > 0)).toBe(true)
    note(pidIn(dir, 'stubborn'))
    note(pidIn(dir, 'graceful'))
    expect(await until(() => existsSync(join(dir, 'termed')))).toBe(true) // the TERM came
    expect(alive(pidIn(dir, 'stubborn'))).toBe(true) // and the KILL did not, yet
    expect(await until(() => !alive(pidIn(dir, 'stubborn')), termMs + 8000)).toBe(true)
  })
})

// A job a Bash call detached before any poll saw it (#1663): its shell leads a group of its own and is gone at once, so the job sits,
// re-parented, in the dead shell's group and outside the child's tree. Only the marker in its launch environment ties it to the session.
// The twin starts the same way with no environment at all (`env -i`): nothing ties it to the session, so it must survive.
// skip: reads /proc/<pid>/environ, which only Linux has (the macOS path is covered with fakes in marked.test.ts)
describe.skipIf(process.platform !== 'linux')(
  'a job detached before any poll is stopped with the session (#1663)',
  () => {
    it('stopGroup leaves the marked job gone and the one with no marker running', async () => {
      const dir = tmp()
      const leave = `-e 'setpgrp(0, 0); exec @ARGV' /bin/sh -c`
      writeFileSync(
        join(dir, 'child.sh'),
        [
          `perl ${leave} 'sleep 600 & echo $! > "$1/job"' sh "$1"`,
          `env -i "$(command -v perl)" ${leave} 'sleep 601 & echo $! > "$1/twin"' sh "$1"`,
          'exit 0',
        ].join('\n'),
      )
      const watch = makeDescendantWatch({ pollMs: 1_000_000 }) // no poll ever sees the job
      const s = spawnDetached(
        {
          command: 'sh',
          args: [join(dir, 'child.sh'), dir],
          cwd: dir,
          env: process.env as Record<string, string>,
          signal: new AbortController().signal,
        },
        { watch, termMs: 60_000 },
      )
      const leader = s.pid as number
      note(leader)
      expect(await until(() => pidIn(dir, 'job') > 0 && pidIn(dir, 'twin') > 0)).toBe(true)
      const job = pidIn(dir, 'job')
      const twin = pidIn(dir, 'twin')
      note(job)
      note(twin) // the test ends the twin itself, by pid and start time (afterEach)
      expect(await until(() => !alive(leader))).toBe(true)
      expect(alive(job) && alive(twin)).toBe(true)
      // The orphaned job is only ever ended when it was left to init or to the user's own systemd (marked.ts spared(), 'parent').
      // A shell that wsl.exe started leaves it to WSL's Relay helper instead, so there it must be kept. The branch comes from the
      // parent measured here, never from the platform; macOS (launchd) and a systemd --user service (how the bridge runs) take 'gone'.
      const adopted = adoptedByInitOrUserSystemd(job)
      process.stderr.write(`#1663 branch: ${adopted ? 'gone' : 'spared'} (job parent ${parentOf(job)})\n`)
      if (process.platform === 'darwin') expect(adopted).toBe(true)
      expect(await stopGroup(leader, s.start as string, { termMs: 100, killMs: 3000 }, { watch })).toBe('gone')
      if (adopted) expect(await until(() => !alive(job))).toBe(true)
      else expect(alive(job)).toBe(true) // spared: the test ends it itself (afterEach), as it does the twin
      expect(alive(twin)).toBe(true)
    })
  },
)

/** The parent of `pid` now: /proc on Linux, ps elsewhere; 0 when it cannot be read. */
function parentOf(pid: number): number {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
    }
    return Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim())
  } catch {
    return 0
  }
}

/** Was `pid` left to init, or to this user's own `systemd --user` (named systemd, ours, a child of init)? */
function adoptedByInitOrUserSystemd(pid: number): boolean {
  const parent = parentOf(pid)
  if (parent === 1) return true
  if (process.platform !== 'linux' || parent <= 1) return false
  try {
    return (
      readFileSync(`/proc/${parent}/comm`, 'utf8').trim() === 'systemd' &&
      statSync(`/proc/${parent}`).uid === process.getuid?.() &&
      parentOf(parent) === 1
    )
  } catch {
    return false
  }
}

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

  it('sends no signal when this process’s own group is unknown', () => {
    expect(refused(row({}), { pid: 4000, pgid: null })).toEqual([])
  })

  it('signals a group leader’s group, and any other process alone', () => {
    expect(refused(row({ pid: 5000, pgid: 5000 }))).toEqual([[-5000, 'SIGKILL']])
    expect(refused(row({ pid: 5001, pgid: 5000 }))).toEqual([[5001, 'SIGKILL']])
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

  it('shares exit confirmation while another thread can finish its sweep', async () => {
    const waiting = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const first = row(11, 10)
    let rows = [first, row(21, 20)]
    const signals: number[] = []
    const watch = makeDescendantWatch({
      read: async () => rows,
      kill: (r) => {
        signals.push(r.pid)
        if (r.pid === 21) rows = [first]
      },
      sleep: async () => {
        waiting.resolve()
        await release.promise
      },
    })
    watch.track(10)
    watch.track(20)
    await watch.refresh(10)
    await watch.refresh(20)
    const exit = watch.sweep(10)
    try {
      expect(await Promise.race([exit.then(() => 'returned'), waiting.promise.then(() => 'waiting')])).toBe('waiting')
      await watch.poll()
      expect(watch.sweep(10)).toBe(exit)
      expect(await watch.sweep(20)).toBe('gone')
      expect(signals).toEqual([11, 21])
    } finally {
      rows = [row(1, 0)]
      release.resolve()
    }
    expect(await exit).toBe('gone')
  })

  it('defers cleanup at the bound and retries only surviving identities, even after the leader pid is reused', async () => {
    const pid = process.pid
    const survivor = row(11, pid)
    const recycled = row(12, pid)
    let rows = [survivor, recycled]
    const signals: ProcessRow[] = []
    const watch = makeDescendantWatch({
      read: async () => rows,
      confirmMs: 0,
      kill: (r) => void signals.push(r),
    })
    const stop = () =>
      stopGroup(
        pid,
        'old',
        { termMs: 0, killMs: 0 },
        {
          watch,
          identity: {
            processStartTime: () => 'new',
            processGroup: () => pid,
          },
        },
      )
    watch.track(pid, 'old')
    await watch.refresh(pid, 'old')
    expect(await stop()).toBe('unknown')
    expect(signals).toEqual([survivor, recycled])
    watch.track(pid, 'new')
    rows = [row(11, 1), row(12, 1, 'replacement'), row(13, pid)]
    await watch.refresh(pid, 'new')
    expect(await stop()).toBe('unknown')
    expect(signals.slice(2)).toEqual([row(11, 1)])
    rows = [row(12, 1, 'replacement'), row(13, pid)]
    expect(await stop()).toBe('gone')
    expect(signals).toHaveLength(3)
    rows = [row(1, 0)]
    await watch.sweep(pid, 'new')
  })

  it('parses ps output and drops lines it cannot read', () => {
    const rows = parseProcessTable('  12   1  12 Mon Jan  1 00:00:00 2026\nnot a row\n')
    expect(rows).toEqual([{ pid: 12, ppid: 1, pgid: 12, started: 'Mon Jan 1 00:00:00 2026' }])
  })

  it('ends a job found under the child at its end, however deep, and not an unrelated process', async () => {
    killed.length = 0
    const w = mk([
      [row(10, 1), row(11, 10), row(12, 11), row(99, 1)],
      [row(12, 1), row(99, 1)],
    ])
    w.track(10)
    await w.refresh(10)
    await w.sweep(10)
    expect(killed).toEqual([12])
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

  it('reports incomplete cleanup and retries recorded descendants after the table recovers', async () => {
    killed.length = 0
    const pid = 2 ** 25
    const rows = [row(pid, 1), row(12, pid), row(13, pid)]
    const tables = [rows]
    const watch = mk(tables)
    watch.track(pid, 'original')
    await watch.refresh(pid, 'original')
    const stop = () => stopGroup(pid, 'original', { termMs: 0, killMs: 0 }, { watch })
    expect(await stop()).toBe('unknown')
    expect(killed).toEqual([])
    tables.push([row(pid, 1, 'new'), row(12, 1), row(13, 1, 'reused'), row(14, pid)], [row(pid, 1, 'new')])
    expect(await stop()).toBe('gone')
    expect(killed).toEqual([12])
  })

  it.each(['unreadable', 'still present'])('retires a %s cleanup after bounded retries', async (failure) => {
    const recorded = [row(10, 1), row(12, 10)]
    let reads = 0
    const watch = makeDescendantWatch({
      read: async () => (++reads === 1 || failure === 'still present' ? recorded : []),
      kill: () => {},
      pollMs: 1_000_000,
    })
    const audits: string[] = []
    const problems: string[] = []
    watch.track(
      10,
      'original',
      (event) => void audits.push(event),
      (text) => void problems.push(text),
    )
    await watch.refresh(10, 'original')
    await watch.sweep(10, 'original')
    for (let i = 0; i < 9; i++) await watch.poll()
    expect(problems).toEqual([])
    await watch.poll()
    const expected =
      failure === 'still present'
        ? 'A process started by this session is still running after ten cleanup attempts.'
        : 'Talos could not confirm that processes started by this session stopped after ten cleanup attempts.'
    expect(problems).toEqual([expected])
    const afterRetries = reads
    expect(afterRetries).toBeGreaterThan(2)
    await watch.poll()
    expect(reads).toBe(afterRetries)
    expect(problems).toEqual([expected])
    expect(audits).toEqual(['sdk_descendants_deferred', 'sdk_descendants_abandoned'])
  })

  it('a pid that was never tracked is not swept', async () => {
    killed.length = 0
    const w = mk([[row(10, 1), row(12, 10)]])
    await w.sweep(10)
    expect(killed).toEqual([])
  })
})
