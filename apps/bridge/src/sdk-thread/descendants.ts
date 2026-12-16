// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// What an SDK child leaves behind when it leaves its process group. A group signal reaches everything that stayed in the child's
// group, but a job that started its own group or session (an MCP server, a shell's background job) is out of its reach. So the
// process table is read while the child works, each process under it is recorded by pid AND start time (a reused pid is a different
// process and never passes), and what is still running from that record when the child ends is signalled.
import { execFile } from 'node:child_process'
import { psEnv } from '../proc-identity.ts'

export type ProcessRow = { pid: number; ppid: number; pgid: number; started: string }
/** One read of the process table; an empty list is a failed read. */
export type ReadTable = () => Promise<ProcessRow[]>

/** Parses `ps -A -o pid=,ppid=,pgid=,lstart=`; pid plus start time tells a process from a reused pid. */
export function parseProcessTable(table: string): ProcessRow[] {
  return table.split('\n').flatMap((line) => {
    const [pid, ppid, pgid, ...started] = line.trim().split(/\s+/)
    const row = { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), started: started.join(' ') }
    return Number.isSafeInteger(row.pid) &&
      Number.isSafeInteger(row.ppid) &&
      Number.isSafeInteger(row.pgid) &&
      row.started
      ? [row]
      : []
  })
}

/** The real table: `ps` in the C locale and, off Linux, UTC (the start time's text is then the same on every read, whatever the Mac's zone), or no rows when it does not answer. */
export const readProcessTable: ReadTable = () =>
  new Promise((resolve) => {
    execFile(
      'ps',
      ['-A', '-o', 'pid=,ppid=,pgid=,lstart='],
      { encoding: 'utf8', timeout: 2000, env: { ...process.env, ...psEnv() }, maxBuffer: 16 * 1024 * 1024 },
      (err, out) => resolve(err ? [] : parseProcessTable(out)),
    )
  })

/** Every process under `rootPids`, however deep. */
function descendantsOf(rows: ProcessRow[], rootPids: number[]): ProcessRow[] {
  const children = new Map<number, ProcessRow[]>()
  for (const r of rows) children.set(r.ppid, [...(children.get(r.ppid) ?? []), r])
  const found: ProcessRow[] = []
  const seen = new Set<number>(rootPids)
  const pending = [...rootPids]
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child.pid)) continue
      seen.add(child.pid)
      found.push(child)
      pending.push(child.pid)
    }
  }
  return found
}

const identity = (r: ProcessRow) => `${r.pid} ${r.started}`

/** What one child started, by pid and start time, recorded from each table read while it runs. */
function makeTracker(cliPid: number, audit?: CleanupAudit, report?: (text: string) => void) {
  const tracked = new Map<string, ProcessRow>()
  // After exit the child's pid may belong to an unrelated process, so only tracked jobs are roots then.
  const record = (rows: ProcessRow[], cliRunning: boolean) => {
    const running = new Set(rows.map(identity))
    if (rows.length === 0) return running // `ps -A` lists itself: no rows is a failed read
    const roots = cliRunning ? [cliPid] : []
    for (const [key, row] of tracked) {
      if (running.has(key)) roots.push(row.pid)
      else tracked.delete(key)
    }
    for (const row of descendantsOf(rows, roots)) tracked.set(identity(row), row)
    return running
  }
  return { pid: cliPid, tracked, record, audit, report, attempts: 0 }
}

export type CleanupAudit = (event: string, fields: Record<string, string>) => void
type Cleanup = 'gone' | 'unknown' | 'present'
const MAX_CLEANUP_RETRIES = 10

export type KillRow = (row: ProcessRow) => void

/** A job leading its own group takes the processes it started since with it; any other is signalled alone. Never this process or its group, never pid 0 or 1. */
export function killRow(row: ProcessRow, own: { pid: number; pgid: number | null }): void {
  if (own.pgid === null || row.pid <= 1 || row.pid === own.pid || row.pgid <= 1 || row.pgid === own.pgid) return
  try {
    if (row.pgid === row.pid) process.kill(-row.pid, 'SIGKILL')
    else process.kill(row.pid, 'SIGKILL')
  } catch {
    // gone
  }
}

export type WatchDeps = {
  read?: ReadTable
  /** How often the table is read while a child works. */
  pollMs?: number
  /** How long to confirm signalled descendants before deferring to the background poll. */
  confirmMs?: number
  sleep?: (ms: number) => Promise<void>
  /** Test seam: how a leftover is ended. */
  kill?: KillRow
}

/**
 * Table reads for every working child. A poll reads the table once for all of them, so the `ps` cost does not grow with the number
 * of sessions. Reads run one at a time, so each table is newer than all that were recorded.
 */
export function makeDescendantWatch(d: WatchDeps = {}) {
  const read = () => (d.read ?? readProcessTable)().catch((): ProcessRow[] => [])
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const pollMs = d.pollMs ?? 1000
  const key = (pid: number, start: string) => `${pid}:${start}`
  const live = new Map<string, ReturnType<typeof makeTracker>>()
  const ended = new Map<string, ReturnType<typeof makeTracker>>()
  const own = (rows: ProcessRow[]) => ({
    pid: process.pid,
    pgid: rows.find((r) => r.pid === process.pid)?.pgid ?? null,
  })
  const sweeping = new Map<string, Promise<Cleanup>>() // an end asked twice (the exit, and the stop) is one end, and both wait for it
  let queue: Promise<unknown> = Promise.resolve()
  let timer: ReturnType<typeof setInterval> | null = null
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const next = queue.then(f, f)
    queue = next.catch(() => {})
    return next
  }
  type Tracker = ReturnType<typeof makeTracker>
  const finish = (t: Tracker, rows: ProcessRow[], signalled?: Set<string>): Cleanup => {
    t.record(rows, false)
    if (!t.tracked.size) return 'gone'
    if (!rows.length) return 'unknown'
    const owner = own(rows)
    for (const row of rows) {
      const id = identity(row)
      if (!t.tracked.has(id) || signalled?.has(id)) continue
      if (d.kill) d.kill(row)
      else killRow(row, owner)
      signalled?.add(id)
    }
    return 'present'
  }
  const confirm = async (t: Tracker): Promise<Cleanup> => {
    const signalled = new Set<string>()
    const check = () => serial(async () => finish(t, await read(), signalled))
    let result = await check()
    if (result !== 'present') return result
    const deadline = performance.now() + (d.confirmMs ?? 1000)
    // A signal can return before the process exits or its parent reaps it. Only table reads hold the shared queue.
    for (;;) {
      result = await check()
      const remaining = deadline - performance.now()
      if (result === 'gone' || remaining <= 0) return result
      await sleep(Math.min(25, remaining))
    }
  }
  const settle = (id: string, t: Tracker, result: Cleanup) => {
    if (result !== 'gone') {
      const fields = { pid: String(t.pid), count: String(t.tracked.size), reason: result }
      if (t.attempts++ === 0) t.audit?.('sdk_descendants_deferred', fields)
      if (t.attempts <= MAX_CLEANUP_RETRIES) return
      t.audit?.('sdk_descendants_abandoned', fields)
      t.report?.(
        result === 'present'
          ? 'A process started by this session is still running after ten cleanup attempts.'
          : 'Talos could not confirm that processes started by this session stopped after ten cleanup attempts.',
      )
    }
    ended.delete(id)
    if (!live.size && !ended.size && timer) {
      clearInterval(timer)
      timer = null
    }
  }
  let polling: Promise<void> | null = null
  const poll = () =>
    (polling ??= serial(async () => {
      const working = [...live]
      const pending = [...ended]
      if (!working.length && !pending.length) return
      const rows = await read()
      for (const [id, t] of working) if (live.get(id) === t) t.record(rows, true)
      for (const [id, t] of pending) if (ended.get(id) === t && !sweeping.has(id)) settle(id, t, finish(t, rows))
    }).finally(() => {
      polling = null
    }))
  return {
    /** Starts recording what the child `pid` (just spawned by this process) starts. */
    track(pid: number, start = '', audit?: CleanupAudit, report?: (text: string) => void): void {
      live.set(key(pid, start), makeTracker(pid, audit, report))
      timer ??= setInterval(() => void poll(), pollMs)
      timer.unref?.()
    },
    /** Records what the child has under it right now (read before an end is asked, while the child still anchors its tree). */
    refresh(pid: number, start = ''): Promise<void> {
      const id = key(pid, start)
      const t = live.get(id)
      if (!t) return Promise.resolve()
      return serial(async () => {
        const rows = await read()
        if (live.get(id) === t) t.record(rows, true)
      })
    },
    /**
     * Signal surviving identities and confirm their exit within the wait. Stop and the exit callback share this attempt.
     */
    sweep(pid: number, start = ''): Promise<Cleanup> {
      const id = key(pid, start)
      const active = sweeping.get(id)
      if (active) return active
      const t = live.get(id) ?? ended.get(id)
      if (!t) return Promise.resolve('gone')
      live.delete(id)
      ended.set(id, t)
      const done = confirm(t)
        .then((result) => {
          settle(id, t, result)
          return result
        })
        .finally(() => void sweeping.delete(id))
      sweeping.set(id, done)
      return done
    },
    poll,
    tracking: (pid: number, start = '') => live.has(key(pid, start)),
  }
}

export type DescendantWatch = ReturnType<typeof makeDescendantWatch>
/** The one watch of this process. */
export const descendantWatch: DescendantWatch = makeDescendantWatch()
