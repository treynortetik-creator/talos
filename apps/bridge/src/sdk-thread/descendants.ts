// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b, and the marked-job sweep from commits 8c9654f3 and 1235b0cb (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// What an SDK child leaves behind when it leaves its process group. A group signal reaches everything that stayed in the child's
// group, but a job that started its own group or session (an MCP server, a shell's background job) is out of its reach. So the
// process table is read while the child works, each process under it is recorded by pid AND start time (a reused pid is a different
// process and never passes), and what is still running from that record when the child ends is signalled. A job that left the tree
// before any read saw it is found once, by the marker in its launch environment (marked.ts), in the first read after the child ended.
import { execFile } from 'node:child_process'
import { psEnv } from '../proc-identity.ts'
import { findMarked, groupSignalOk, type MarkDeps, spared, systemMarkDeps } from './marked.ts'

export type ProcessRow = { pid: number; ppid: number; pgid: number; started: string }
/** One read of the process table; an empty list is a read that listed nothing (`ps -A` lists itself, so it is a failed one in effect), a rejection a read that did not happen. */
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

/** The real table: `ps` in the C locale and, off Linux, UTC (the start time's text is then the same on every read, whatever the Mac's zone). Rejects when `ps` does not answer. */
export const readProcessTable: ReadTable = () =>
  new Promise((resolve, reject) => {
    execFile(
      'ps',
      ['-A', '-o', 'pid=,ppid=,pgid=,lstart='],
      { encoding: 'utf8', timeout: 2000, env: { ...process.env, ...psEnv() }, maxBuffer: 16 * 1024 * 1024 },
      (err, out) => (err ? reject(err) : resolve(parseProcessTable(out))),
    )
  })

/** Every process under `rootPids`, however deep. */
function descendantsOf(rows: ProcessRow[], rootPids: number[]): ProcessRow[] {
  const children = new Map<number, ProcessRow[]>()
  for (const r of rows) {
    const siblings = children.get(r.ppid)
    if (siblings) siblings.push(r)
    else children.set(r.ppid, [r])
  }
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
function makeTracker(
  cliPid: number,
  audit?: CleanupAudit,
  report?: (text: string) => void,
  start = '',
  marker?: string,
  working: () => boolean = () => true,
) {
  const tracked = new Map<string, ProcessRow>()
  const marked = new Set<string>() // the identities found by the marker, not by the tree
  const exempt = new Set<string>() // identities that are never signalled (marked.ts spared): they do not hold the cleanup open
  const groups = new Map<number, string>() // groups led by a job seen here, with its identity (`groupJobs`)
  /** What the child had under it when `keep` was called: its own helpers, which `endJobs` leaves alone. Null: jobs are never ended while it runs. */
  const kept: { ids: ReadonlySet<string> | null } = { ids: null }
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
    if (kept.ids) for (const row of descendantsOf(rows, groupJobs(rows))) tracked.set(identity(row), row)
    return running
  }
  /**
   * What a job left behind in its own group when it ended (`cmd &`): nothing but the group says whose it is. A group is known by the leader
   * seen here, and forgotten with its last member or when its number has another leader, so a number used again is never taken for it.
   */
  const groupJobs = (rows: ProcessRow[]): number[] => {
    for (const [pgid, leader] of groups) {
      const members = rows.filter((r) => r.pgid === pgid)
      const now = members.find((r) => r.pid === pgid)
      if (members.length === 0 || (now && identity(now) !== leader)) groups.delete(pgid)
    }
    for (const [id, row] of tracked) if (row.pid === row.pgid && !kept.ids?.has(id)) groups.set(row.pgid, id)
    const left = rows.filter((r) => r.ppid === 1 && groups.has(r.pgid) && !tracked.has(identity(r)))
    for (const row of left) tracked.set(identity(row), row)
    return left.map((r) => r.pid)
  }
  return {
    pid: cliPid,
    start,
    marker,
    working,
    quiet: 0, // looks in a row that found it at rest
    marksDone: false,
    tableFails: 0,
    tracked,
    marked,
    exempt,
    record,
    audit,
    report,
    attempts: 0,
    kept,
  }
}

export type CleanupAudit = (event: string, fields: Record<string, string>) => void
type Cleanup = 'gone' | 'unknown' | 'present'
const MAX_CLEANUP_RETRIES = 10
const MAX_TABLE_FAILS = 3
/** How many more looks read the table after a child came to rest: a job its last moment detached is still seen. */
const LOOKS_AFTER_WORK = 3
/**
 * While every child rests, only one look in this many reads the table (one look a second: every 10 s). A job started at rest in a group
 * of its own, whose parent ends before the next read, is found by its marker alone, which macOS may hide: so not much longer.
 */
const REST_LOOKS = 10

/** `groupOk` false: signal the pid alone even when it leads a group (someone in the group is not ours). */
export type KillRow = (row: ProcessRow, groupOk?: boolean) => void

/** A job leading its own group takes the processes it started since with it; any other is signalled alone. Never this process or its group, never pid 0 or 1. */
export function killRow(row: ProcessRow, own: { pid: number; pgid: number | null }, groupOk = true): void {
  if (own.pgid === null || row.pid <= 1 || row.pid === own.pid || row.pgid <= 1 || row.pgid === own.pgid) return
  try {
    if (row.pgid === row.pid && groupOk) process.kill(-row.pid, 'SIGKILL')
    else process.kill(row.pid, 'SIGKILL')
  } catch {
    // gone
  }
}

export type WatchDeps = {
  read?: ReadTable
  /** How often the table is read while a child works (at rest: every REST_LOOKS of these). */
  pollMs?: number
  /** How long to confirm signalled descendants before deferring to the background poll. */
  confirmMs?: number
  sleep?: (ms: number) => Promise<void>
  /** Test seam: how a leftover is ended. */
  kill?: KillRow
  /** Test seam: what the marked-job scan reads of the system (marked.ts). */
  marks?: MarkDeps
}

/**
 * Table reads for every working child. A poll reads the table once for all of them, so the `ps` cost does not grow with the number
 * of sessions. Reads run one at a time, so each table is newer than all that were recorded.
 */
export function makeDescendantWatch(d: WatchDeps = {}) {
  let readFailed = false // the last read rejected (ps could not run), as opposed to listing nothing
  const read = async (): Promise<ProcessRow[]> => {
    try {
      const rows = await (d.read ?? readProcessTable)()
      readFailed = false
      return rows
    } catch {
      readFailed = true
      return []
    }
  }
  const marks = d.marks ?? systemMarkDeps()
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
  const auditMarked = (t: Tracker, count: number, spare: Record<string, number>, unread: number, reason?: string) => {
    const why = Object.entries(spare)
      .sort(([x], [y]) => (x < y ? -1 : 1))
      .map(([k, n]) => `${k}:${n}`)
      .join(',')
    if (count > 0 || why) t.audit?.('sdk_marked_swept', { pid: String(t.pid), count: String(count), spared: why })
    if (unread > 0)
      t.audit?.('sdk_marked_unread', { pid: String(t.pid), count: String(unread), ...(reason ? { reason } : {}) })
  }
  /** The one look for jobs that carry the child's marker: after it ended, in a read that listed something. */
  const addMarked = async (t: Tracker, rows: ProcessRow[]) => {
    if (!t.marker) return
    try {
      if ((await marks.startOf(t.pid)) === t.start) return // the child still lives: this is not its end
      const skip = new Set([t.pid, ...[...t.tracked.values()].map((r) => r.pid)])
      const scan = await findMarked(t.start, t.marker, rows, marks, skip)
      for (const row of scan.rows) {
        t.tracked.set(identity(row), row)
        t.marked.add(identity(row))
      }
      // what was spared is never this child's to end: no later read adds it, or what is under it, as a descendant of a marked row
      for (const row of scan.sparedRows) t.exempt.add(identity(row))
      auditMarked(t, scan.rows.length, scan.spared, scan.unread, scan.unreadReason)
    } catch {
      auditMarked(t, 0, {}, 1) // nothing read is nothing signalled
    }
    t.marksDone = true
  }
  /** Rows that were spared, and everything under them, are no longer tracked: `record` finds them again from a marked or tracked root. */
  const dropExempt = (t: Tracker, rows: ProcessRow[]) => {
    if (!t.exempt.size) return
    const byPid = new Map(rows.map((r) => [r.pid, r] as const))
    for (const [id, row] of [...t.tracked]) {
      const seen = new Set<number>()
      for (let cur: ProcessRow | undefined = row; cur && !seen.has(cur.pid); cur = byPid.get(cur.ppid)) {
        seen.add(cur.pid)
        if (t.exempt.has(identity(cur))) {
          t.exempt.add(id)
          t.tracked.delete(id)
          break
        }
      }
    }
  }
  const finish = async (t: Tracker, rows: ProcessRow[], signalled?: Set<string>): Promise<Cleanup> => {
    t.record(rows, false)
    dropExempt(t, rows)
    if (t.marker && !t.marksDone) {
      if (!rows.length) {
        if (!readFailed || t.tracked.size) return 'unknown' // a read that listed nothing: the jobs are looked for in a later one
        // ps could not run: asked again by the retry, three times in all. A host without ps then stops there, long before the ten
        // retries that warn the owner.
        if (++t.tableFails < MAX_TABLE_FAILS) return 'unknown'
        t.marksDone = true
        t.audit?.('sdk_marked_unread', { pid: String(t.pid), count: '1', reason: 'table' })
        return 'gone'
      }
      await addMarked(t, rows)
      dropExempt(t, rows)
    }
    if (!t.tracked.size) return 'gone'
    if (!rows.length) return 'unknown'
    const owner = own(rows)
    const todo = rows.filter((r) => t.tracked.has(identity(r)) && !signalled?.has(identity(r)))
    const spare = new Map<string, string>()
    for (const strict of [false, true]) {
      const part = todo.filter((r) => t.marked.has(identity(r)) === strict)
      const why = await spared(part, rows, marks, strict)
      for (const r of part) if (why.has(r.pid)) spare.set(identity(r), why.get(r.pid) as string)
    }
    const ours = new Set([...t.tracked.values()].map((r) => r.pid))
    for (const row of todo) {
      const id = identity(row)
      if (spare.has(id)) {
        t.exempt.add(id)
        t.tracked.delete(id)
        continue
      }
      const groupOk = !t.marker || (await groupSignalOk(row, rows, ours, marks))
      if (d.kill) d.kill(row, groupOk)
      else killRow(row, owner, groupOk)
      signalled?.add(id)
    }
    return t.tracked.size ? 'present' : 'gone'
  }
  const confirm = async (t: Tracker): Promise<Cleanup> => {
    const signalled = new Set<string>()
    const check = () => serial(async () => await finish(t, await read(), signalled))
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
  let skipped = 0
  /**
   * One look of the timer. A child at rest starts next to nothing, and what it started before is recorded already, so the whole table
   * is not read each second for it. A stop reads it anyway while the child still lives (`refresh`), and an ended child's leftovers are
   * followed at every look.
   */
  const look = () => {
    let due = ended.size > 0
    for (const t of live.values()) {
      t.quiet = t.working() ? 0 : t.quiet + 1
      if (t.quiet <= LOOKS_AFTER_WORK) due = true
    }
    if (!due && ++skipped < REST_LOOKS) return
    skipped = 0
    void poll()
  }
  let polling: Promise<void> | null = null
  const poll = () =>
    (polling ??= serial(async () => {
      const working = [...live]
      const pending = [...ended]
      if (!working.length && !pending.length) return
      const rows = await read()
      for (const [id, t] of working) if (live.get(id) === t) t.record(rows, true)
      for (const [id, t] of pending) if (ended.get(id) === t && !sweeping.has(id)) settle(id, t, await finish(t, rows))
    }).finally(() => {
      polling = null
    }))
  return {
    /**
     * Starts recording what the child `pid` (just spawned by this process) starts. `marker` (`NAME=value`): the entry its jobs carry in
     * their launch environment. `working`: false while it rests (no turn, no background task); without it, it always works.
     */
    track(
      pid: number,
      start = '',
      audit?: CleanupAudit,
      report?: (text: string) => void,
      marker?: string,
      working?: () => boolean,
    ): void {
      live.set(key(pid, start), makeTracker(pid, audit, report, start, marker, working))
      timer ??= setInterval(look, pollMs)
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
    /** What the child has under it now is its own: `endJobs` ends only what it starts from here on. */
    keep(pid: number, start = ''): Promise<void> {
      const t = live.get(key(pid, start))
      if (!t) return Promise.resolve()
      return serial(async () => {
        const rows = await read()
        t.record(rows, true)
        if (rows.length > 0) t.kept.ids = new Set(t.tracked.keys())
      })
    },
    /**
     * Ends what the child started since `keep`, and what that started, while the child itself runs on. True: a later read of the table
     * shows none of it. `helper`: the executable of a direct child that is the program's own and stays.
     */
    async endJobs(pid: number, start: string, helper: RegExp): Promise<boolean> {
      const t = live.get(key(pid, start))
      const kept = t?.kept.ids
      if (!t || !kept) return false
      const deadline = performance.now() + (d.confirmMs ?? 1000)
      const helpers = new Set<string>()
      const look = async (): Promise<boolean> => {
        const rows = await read()
        if (rows.length === 0) return false
        t.record(rows, true)
        const byPid = new Map(rows.map((r) => [r.pid, r] as const))
        const isKept = (r: ProcessRow | undefined) => r !== undefined && kept.has(identity(r))
        /** The child, and a kept process with kept ones under it, is the program; any other kept one is a server with its own work. */
        const programs = new Set([pid, ...rows.filter(isKept).map((r) => r.ppid)])
        const ofServer = (row: ProcessRow): boolean => {
          const seen = new Set<number>()
          for (let up = byPid.get(row.ppid); up && !seen.has(up.pid); up = byPid.get(up.ppid)) {
            if (isKept(up)) return !programs.has(up.pid)
            seen.add(up.pid)
          }
          return false
        }
        const jobs = rows.filter(
          (r) => t.tracked.has(identity(r)) && !isKept(r) && !helpers.has(identity(r)) && !ofServer(r),
        )
        if (jobs.length === 0) return true
        const direct = jobs.filter((r) => programs.has(r.ppid))
        const names = direct.length > 0 ? (await marks.psComm(direct.map((r) => r.pid))).stdout : ''
        for (const line of names.split('\n')) {
          const [, p, exe] = /^\s*(\d+)\s+(.+)$/.exec(line.trimEnd()) ?? []
          const row = byPid.get(Number(p))
          if (row && exe && helper.test(exe)) helpers.add(identity(row))
        }
        const todo = jobs.filter((r) => !helpers.has(identity(r)))
        const spare = await spared(todo, rows, marks, false)
        const ours = new Set([...t.tracked.values()].map((r) => r.pid))
        const owner = own(rows)
        for (const row of todo) {
          if (spare.has(row.pid)) continue
          const groupOk = await groupSignalOk(row, rows, ours, marks)
          if (d.kill) d.kill(row, groupOk)
          else killRow(row, owner, groupOk)
        }
        return todo.length === 0
      }
      for (;;) {
        if (await serial(look)) return true
        if (performance.now() >= deadline) return false
        await sleep(25)
      }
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
