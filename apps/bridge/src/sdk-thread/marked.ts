// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit 8c9654f3, and the macOS .app rule from commit 1235b0cb (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// The jobs a session's CLI detached (#1663). Each CLI is started with its own TALOS_SDK_CLI=<uuid> (spawn.ts), and every process it
// starts inherits it. A detached job (`nohup cmd &`) can leave the CLI's tree before any table read sees it, so after the CLI has
// ended the processes that started since then are asked for the marker in their launch environment, and the ones that carry it
// are ended with the session. Never read while the CLI lives: a session that holds a background task (#1660) keeps it.
//
// Linux reads /proc/<pid>/environ; macOS asks `ps -E`. Anything that cannot be read is spared, never ended. T3's rule is kept as it is
// (T3 only); the spare list beyond it is Talos's: this process and its ancestors, a terminal multiplexer and all it started (a new
// tmux server copies the marker into its global environment), another cgroup (systemd-run, a desktop launch) and WSL's /init.
// Runtime-neutral: node: APIs only.
import { execFile } from 'node:child_process'
import { open, readFile, readlink, stat } from 'node:fs/promises'
import { parseProcStat, processStartTime, psEnv as psEnvVars, utcStartToken } from '../proc-identity.ts'
import type { ProcessRow } from './descendants.ts'

/** What a `ps` run gave: its exit code (null when it did not end normally) and what it printed. */
export type PsRun = { code: number | null; stdout: string }

/** Everything the scan reads of the system, so a test can give a world of its own. A read that fails rejects (or answers null / no text). */
export type MarkDeps = {
  platform: NodeJS.Platform
  /** This process: never ended, nor are its ancestors or its group. */
  selfPid: number
  /** The user this process runs as; null when there is none to compare (only same-user processes are looked at). */
  selfUid: number | null
  /** /proc/<pid>/environ as NUL-separated text. */
  readEnviron(pid: number): Promise<string>
  readCgroup(pid: number): Promise<string>
  /** /proc/<pid>/exe: where the executable is. */
  readExe(pid: number): Promise<string>
  /** /proc/<pid>/comm: the name the process runs under (readable when its exe is not). */
  readComm(pid: number): Promise<string>
  /** A start token (proc-identity.ts), null when it cannot be read. */
  startOf(pid: number): Promise<string | null>
  /** The owner of /proc/<pid>, null when it is gone. */
  uidOf(pid: number): Promise<number | null>
  /** `ps -E -ww -o pid=,command= -p <pids>` */
  psEnv(pids: number[]): Promise<PsRun>
  /** `ps -ww -o pid=,comm= -p <pids>` */
  psComm(pids: number[]): Promise<PsRun>
}

export type MarkedScan = {
  /** The rows to add: they carry the marker, started since the CLI, and are not spared. */
  rows: ProcessRow[]
  /** The marked rows that were left alone (they are never tracked or signalled afterwards), and why, by reason. */
  sparedRows: ProcessRow[]
  spared: Record<string, number>
  /** Candidates whose environment could not be read (or the ones a failed ps was asked about). */
  unread: number
  /** Why, when it was not a single unreadable process: `ps_env_hidden` (ps -E printed no environment, as macOS 26 does). */
  unreadReason?: string
}

/** The longest environment read, in bytes. A longer one is cut at its last whole entry: the marker beyond the cut is not seen. */
export const ENVIRON_CAP = 1024 * 1024
/** How long one read of /proc may take before the process is left alone. */
export const READ_MS = 200
const MAX_READS = 16
const PS_CHUNK = 200
const MULTIPLEXER = /^(tmux|screen)(-[0-9][0-9.]*)?$/
const MACOS_APP_BUNDLE_EXECUTABLE = /^\/(?:.+\/)?[^/]+\.app\/Contents\/MacOS\/.+/i

/** `p`, or a rejection (ETIMEDOUT) after `ms`: a read of /proc that hangs must not hold the sweep. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

/** At most `cap` bytes of a file, ending on a whole NUL-terminated entry when the cap cut it short. Rejects when it cannot be read in time. */
export function readCapped(path: string, cap = ENVIRON_CAP, ms = READ_MS): Promise<string> {
  const read = async () => {
    const fh = await open(path, 'r')
    try {
      const chunks: Buffer[] = []
      let total = 0
      while (total < cap) {
        const buf = Buffer.allocUnsafe(Math.min(65536, cap - total))
        const { bytesRead } = await fh.read(buf, 0, buf.length, null)
        if (bytesRead <= 0) break
        chunks.push(buf.subarray(0, bytesRead))
        total += bytesRead
      }
      const text = Buffer.concat(chunks).toString('latin1')
      return total >= cap ? text.slice(0, text.lastIndexOf('\0') + 1) : text
    } finally {
      await fh.close().catch(() => undefined)
    }
  }
  return within(read(), ms)
}

const runPs = (args: string[]): Promise<PsRun> =>
  new Promise((resolve) => {
    execFile(
      'ps',
      args,
      { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...psEnvVars() } },
      (err, stdout) => {
        const code = (err as { code?: unknown } | null)?.code
        resolve({
          code: err ? (typeof code === 'number' ? code : null) : 0,
          stdout: typeof stdout === 'string' ? stdout : '',
        })
      },
    )
  })

/** The real system. Every read of /proc is asynchronous and bounded in time. */
export const systemMarkDeps = (): MarkDeps => {
  let boot: Promise<string | null> | undefined
  const bootId = () =>
    (boot ??= within(readFile('/proc/sys/kernel/random/boot_id', 'utf8'), READ_MS).then(
      (t) => t.replace(/[^0-9a-f]/gi, '').slice(0, 12) || null,
      () => null,
    ))
  return {
    platform: process.platform,
    selfPid: process.pid,
    selfUid: typeof process.getuid === 'function' ? process.getuid() : null,
    readEnviron: (pid) => readCapped(`/proc/${pid}/environ`),
    readCgroup: (pid) => within(readFile(`/proc/${pid}/cgroup`, 'utf8'), READ_MS),
    readExe: (pid) => within(readlink(`/proc/${pid}/exe`), READ_MS),
    readComm: (pid) => within(readFile(`/proc/${pid}/comm`, 'utf8'), READ_MS),
    startOf: async (pid) => {
      if (process.platform !== 'linux') return processStartTime(pid)
      try {
        const stat = parseProcStat(await within(readFile(`/proc/${pid}/stat`, 'utf8'), READ_MS))
        const id = await bootId()
        return stat && id ? `linux:${id}:${stat.startTicks}` : null
      } catch {
        return null
      }
    },
    uidOf: async (pid) => {
      try {
        return (await within(stat(`/proc/${pid}`), READ_MS)).uid
      } catch {
        return null
      }
    },
    psEnv: (pids) => runPs(['-E', '-ww', '-o', 'pid=,command=', '-p', pids.join(',')]),
    psComm: (pids) => runPs(['-ww', '-o', 'pid=,comm=', '-p', pids.join(',')]),
  }
}

/** `ps -p` exits 1 when any pid has gone, and still lists the rest: that output is used. Any other failure is no answer. */
const usable = (r: PsRun | null): string | null =>
  r !== null && (r.code === 0 || (r.code === 1 && r.stdout.trim() !== '')) ? r.stdout : null

const attempt = async (f: () => Promise<PsRun>): Promise<PsRun | null> => {
  try {
    return await f()
  } catch {
    return null
  }
}

const chunks = <T>(xs: T[], n: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n))
  return out
}

const bump = (m: Record<string, number>, k: string) => {
  m[k] = (m[k] ?? 0) + 1
}
const basename = (exe: string) =>
  exe
    .replace(/ \(deleted\)$/, '')
    .split('/')
    .pop() ?? ''
const hasMuxEntry = (entries: Iterable<string>) => {
  for (const e of entries) if (e.startsWith('TMUX=') || e.startsWith('STY=')) return true
  return false
}

function parsePsExecutablePaths(psCommOutput: string): Map<number, string> {
  const executables = new Map<number, string>()
  for (const line of psCommOutput.split('\n')) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line.trimEnd())
    if (match) executables.set(Number(match[1]), match[2] as string)
  }
  return executables
}

function parseMarkedMacOsPsPids(psEnvOutput: string, marker: string): Set<number> {
  return new Set(
    psEnvOutput.split('\n').flatMap((line) => {
      const [pid, ...words] = line.trim().split(/\s+/)
      return words.includes(marker) ? [Number(pid)] : []
    }),
  )
}

function findProcessRootInTable(row: ProcessRow, byPid: Map<number, ProcessRow>): ProcessRow {
  let current = row
  const seen = new Set<number>([current.pid])
  while (current.ppid !== 1) {
    const parent = byPid.get(current.ppid)
    if (parent === undefined || seen.has(parent.pid)) break
    seen.add(parent.pid)
    current = parent
  }
  return current
}

/**
 * The processes of `rows` that carry `marker` in `ps -E` output, except LaunchServices-launched `.app` bundles (a root with ppid 1 whose
 * executable is under `.app/Contents/MacOS/`) and their descendants in `rows`. A launchd root whose executable is unknown is spared too.
 */
export async function selectMarkedMacOsDescendants(
  rows: ProcessRow[],
  psEnvOutput: string,
  marker: string,
  readExecutables: (pids: number[]) => Promise<string>,
): Promise<ProcessRow[]> {
  const marked = parseMarkedMacOsPsPids(psEnvOutput, marker)
  const byPid = new Map(rows.map((row) => [row.pid, row] as const))
  const candidates = rows.flatMap((row) =>
    marked.has(row.pid) ? [{ row, root: findProcessRootInTable(row, byPid) }] : [],
  )
  const launchdRoots = new Set(candidates.flatMap(({ root }) => (root.ppid === 1 ? [root.pid] : [])))
  if (launchdRoots.size === 0) return candidates.map(({ row }) => row)
  // `comm` is the executable path, never argv, so a CLI job passing a `.app` path is still stopped.
  const executables = parsePsExecutablePaths(await readExecutables([...launchdRoots]))
  return candidates.flatMap(({ row, root }) => {
    if (root.ppid !== 1) return [row]
    const executable = executables.get(root.pid)
    return executable === undefined || MACOS_APP_BUNDLE_EXECUTABLE.test(executable) ? [] : [row]
  })
}

function linuxStart(token: string | null): { boot: string; ticks: number } | null {
  const m = /^linux:([0-9a-f]+):(\d+)$/.exec(token ?? '')
  return m ? { boot: m[1] as string, ticks: Number(m[2]) } : null
}
const utcMs = (token: string | null): number | null => {
  const m = /^utc:(\d+)$/.exec(token ?? '')
  return m ? Number(m[1]) : null
}
const asafe = async <T>(f: () => Promise<T> | T): Promise<T | null> => {
  try {
    return await f()
  } catch {
    return null
  }
}

/** `f` over `items`, at most `n` at a time; the answers are in the order of the items. */
async function pool<T, R>(items: T[], n: number, f: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    for (let k = next++; k < items.length; k = next++) out[k] = await f(items[k] as T)
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}

/** What a scan of the table found: the marked rows, the rows that started since the CLI (to walk up through), and who has TMUX= or STY=. */
type Found = { found: ProcessRow[]; since: ProcessRow[]; muxEnv: Set<number> }

async function linuxCandidates(
  cliStart: string,
  marker: string,
  table: ProcessRow[],
  skip: ReadonlySet<number>,
  d: MarkDeps,
  out: MarkedScan,
): Promise<Found> {
  const res: Found = { found: [], since: [], muxEnv: new Set() }
  const cli = linuxStart(cliStart)
  if (!cli) return res
  type One = { row: ProcessRow; since: boolean; state?: 'unread' | 'reused' | 'marked'; mux?: boolean }
  const rows = table.filter((r) => r.pid > 2 && r.ppid !== 2) // pid 1, kernel threads and their kin are nobody's job
  const ones = await pool(rows, MAX_READS, async (row): Promise<One> => {
    const first = await asafe(() => d.startOf(row.pid))
    const at = linuxStart(first)
    if (!at || at.boot !== cli.boot || at.ticks < cli.ticks) return { row, since: false } // before the CLI, or cannot be compared
    if (skip.has(row.pid)) return { row, since: true }
    const uid = await asafe(() => d.uidOf(row.pid))
    if (uid === null || (d.selfUid !== null && uid !== d.selfUid)) return { row, since: true } // another user's, or gone
    const env = await asafe(() => d.readEnviron(row.pid))
    if (env === null || env === '') return { row, since: true, state: 'unread' }
    const entries = env.split('\0')
    if (!entries.includes(marker)) return { row, since: true }
    // the pid may have been reused while the environment was read: the start must still be the one that was compared
    if ((await asafe(() => d.startOf(row.pid))) !== first) return { row, since: true, state: 'reused' }
    return { row, since: true, state: 'marked', mux: hasMuxEntry(entries) }
  })
  for (const o of ones) {
    if (o.since) res.since.push(o.row)
    if (o.state === 'unread') out.unread++
    else if (o.state === 'reused') bump(out.spared, 'reused')
    else if (o.state === 'marked') {
      res.found.push(o.row)
      if (o.mux) res.muxEnv.add(o.row.pid)
    }
  }
  return res
}

/**
 * Is `ps -E` readable at all? Our own row must hold our HOME (the very value, when we have one): a parser sanity check. It proves little
 * more. Measured on macOS 26: ps prints the asking process's own environment and hides every other process's, even the same user's, so
 * each candidate row is judged on its own (`rowShowsEnvironment`).
 */
function showsEnvironment(psEnvOutput: string, selfPid: number): boolean {
  const home = process.env.HOME
  for (const line of psEnvOutput.split('\n')) {
    const [pid, ...words] = line.trim().split(/\s+/)
    if (Number(pid) !== selfPid) continue
    return words.some((w) => (home ? w === `HOME=${home}` : w.startsWith('HOME=')))
  }
  return false
}

/** Does this `ps -E` row show an environment? Some word after the command is PATH= or HOME= (or the marker): a launched process has one. */
function rowShowsEnvironment(words: string[], marker: string): boolean {
  return words.some((w) => w === marker || w.startsWith('PATH=') || w.startsWith('HOME='))
}

async function macCandidates(
  cliStart: string,
  marker: string,
  table: ProcessRow[],
  skip: ReadonlySet<number>,
  d: MarkDeps,
  out: MarkedScan,
): Promise<Found> {
  const res: Found = { found: [], since: [], muxEnv: new Set() }
  const cli = utcMs(cliStart)
  if (cli === null) return res
  res.since = table.filter((row) => {
    const at = utcMs(utcStartToken(row.started))
    return row.pid > 1 && at !== null && at >= cli
  })
  const candidates = res.since.filter((r) => !skip.has(r.pid) && r.pid !== d.selfPid)
  let text = ''
  for (const chunk of chunks(candidates, PS_CHUNK)) {
    // this process is asked about too, as a sanity check of the output: our own row must show our own environment
    const got = usable(await attempt(() => d.psEnv([...chunk.map((r) => r.pid), d.selfPid])))
    if (got === null) out.unread += chunk.length
    else if (!showsEnvironment(got, d.selfPid)) {
      out.unread += chunk.length
      out.unreadReason = 'ps_env_hidden'
    } else {
      text += `${got}\n`
      // a candidate printed without any environment (macOS 26 hides other processes') is neither marked nor unmarked: it is unread
      const shown = new Map<number, boolean>()
      for (const line of got.split('\n')) {
        const [pid, ...words] = line.trim().split(/\s+/)
        shown.set(Number(pid), rowShowsEnvironment(words, marker))
      }
      const hidden = chunk.filter((r) => shown.get(r.pid) === false).length
      if (hidden > 0) {
        out.unread += hidden
        out.unreadReason = 'ps_env_hidden'
      }
    }
  }
  if (text === '') return res
  for (const line of text.split('\n')) {
    const [pid, ...words] = line.trim().split(/\s+/)
    if (hasMuxEntry(words)) res.muxEnv.add(Number(pid))
  }
  res.found = await selectMarkedMacOsDescendants(
    candidates,
    text,
    marker,
    async (pids) => usable(await attempt(() => d.psComm(pids))) ?? '',
  )
  return res
}

/**
 * Is this row the user's own `systemd --user` (the subreaper their orphans are left to)? It is named systemd, belongs to this user and is
 * a child of init. The name is the executable's when that can be read (`exe`), else /proc/<pid>/comm (this one hides its executable).
 */
async function isUserSystemd(row: ProcessRow | undefined, exe: string | null, d: MarkDeps): Promise<boolean> {
  if (!row || row.ppid !== 1 || d.platform !== 'linux') return false
  const uid = await asafe(() => d.uidOf(row.pid))
  if (uid === null || d.selfUid === null || uid !== d.selfUid) return false
  if (exe !== null) return basename(exe) === 'systemd'
  return (await asafe(() => d.readComm(row.pid)))?.trim() === 'systemd'
}

/** The executable of each pid: null where it cannot be read. */
async function executables(
  pids: number[],
  d: MarkDeps,
  table: Map<number, ProcessRow>,
): Promise<Map<number, string | null>> {
  const out = new Map<number, string | null>()
  if (d.platform === 'linux') {
    const got = await pool(pids, MAX_READS, (pid) => asafe(() => d.readExe(pid)))
    pids.forEach((pid, i) => void out.set(pid, got[i] ?? null))
    // The user's own `systemd --user` hides its executable (it is not dumpable) but not its name: it is known by being the user's, named
    // systemd, and a child of init. It is the only process left unreadable that is let pass.
    for (const pid of pids) {
      if (out.get(pid) === null && (await isUserSystemd(table.get(pid), null, d))) out.set(pid, '/proc/comm/systemd')
    }
  } else if (d.platform === 'darwin') {
    for (const chunk of chunks(pids, PS_CHUNK)) {
      const found = parsePsExecutablePaths(usable(await attempt(() => d.psComm(chunk))) ?? '')
      for (const pid of chunk) out.set(pid, found.get(pid) ?? null)
    }
  }
  return out
}

/** What `spared` knows about the scan that found the rows (absent when it is asked at the moment of a signal). */
type Scan = { since: ProcessRow[]; muxEnv: ReadonlySet<number> }

/**
 * Which of `rows` must not be ended, and why (`table` is the whole table the rows came from). Always: this process, its ancestors and its
 * group, a terminal multiplexer and everything under one. `strict` (the rows found by their marker, which are no proven descendants)
 * also spares what cannot be read (the row or any ancestor), ssh and everything under it, and on Linux what is in another cgroup or is
 * WSL's /init. With the `scan`: what started inside tmux or screen (TMUX= or STY=) and what it started, and anything whose topmost
 * ancestor since the CLI was left to anything but init or the user's own systemd (an app the owner had open, a shell).
 */
export async function spared(
  rows: ProcessRow[],
  table: ProcessRow[],
  d: MarkDeps,
  strict: boolean,
  scan?: Scan,
): Promise<Map<number, string>> {
  const out = new Map<number, string>()
  if (rows.length === 0) return out
  const byPid = new Map(table.map((r) => [r.pid, r] as const))
  const chainOf = (row: ProcessRow): number[] => {
    const chain = [row.pid]
    for (let cur = row; cur.ppid > 1; ) {
      const parent = byPid.get(cur.ppid)
      if (!parent || chain.includes(parent.pid)) break
      chain.push(parent.pid)
      cur = parent
    }
    return chain
  }
  const selfRow = byPid.get(d.selfPid)
  const mine = new Set(selfRow ? chainOf(selfRow) : [d.selfPid])
  const chains = new Map(rows.map((r) => [r.pid, chainOf(r)] as const))
  const exes = await executables([...new Set([...chains.values()].flat())], d, byPid)
  const sinceByPid = new Map((scan?.since ?? []).map((r) => [r.pid, r] as const))
  const topOf = (row: ProcessRow): ProcessRow => {
    let cur = row
    const seen = new Set([cur.pid])
    for (let up = sinceByPid.get(cur.ppid); up && !seen.has(up.pid); up = sinceByPid.get(cur.ppid)) {
      seen.add(up.pid)
      cur = up
    }
    return cur
  }
  let ownCgroup: string | null | undefined
  for (const row of rows) {
    const chain = chains.get(row.pid) ?? []
    const exe = exes.get(row.pid) ?? null
    const why = await (async () => {
      if (row.pid <= 1 || mine.has(row.pid)) return 'self'
      if (selfRow && row.pgid === selfRow.pgid) return 'own-group'
      if (strict && chain.some((p) => (exes.get(p) ?? null) === null)) return 'unread'
      if (chain.some((p) => MULTIPLEXER.test(basename(exes.get(p) ?? '')))) return 'multiplexer'
      if (!strict) return null
      if (chain.some((p) => basename(exes.get(p) ?? '') === 'ssh')) return 'ssh'
      if (scan) {
        if (chain.some((p) => scan.muxEnv.has(p))) return 'mux-env'
        const top = topOf(row)
        if (top.ppid !== 1) {
          if (!(await isUserSystemd(byPid.get(top.ppid), exes.get(top.ppid) ?? null, d))) return 'parent'
        }
      }
      if (d.platform !== 'linux') return null
      if (exe?.replace(/ \(deleted\)$/, '') === '/init') return 'init'
      ownCgroup ??= await asafe(() => d.readCgroup(d.selfPid))
      const theirs = await asafe(() => d.readCgroup(row.pid))
      if (ownCgroup === null || theirs === null) return 'unread'
      return theirs === ownCgroup ? null : 'cgroup'
    })()
    if (why) out.set(row.pid, why)
  }
  return out
}

/**
 * The rows to add for one CLI: processes of `table` that started at or after `cliStart` (not the ones in `skip`: the CLI and what is
 * tracked already), that carry exactly `marker` (`NAME=value`) in their launch environment, and that are not spared. A pid whose start
 * changes while its environment is read is a reused pid and is left alone.
 */
export async function findMarked(
  cliStart: string,
  marker: string,
  table: ProcessRow[],
  d: MarkDeps,
  skip: ReadonlySet<number> = new Set(),
): Promise<MarkedScan> {
  const out: MarkedScan = { rows: [], sparedRows: [], spared: {}, unread: 0 }
  if (!marker || table.length === 0) return out
  const scan =
    d.platform === 'linux'
      ? await linuxCandidates(cliStart, marker, table, skip, d, out)
      : d.platform === 'darwin'
        ? await macCandidates(cliStart, marker, table, skip, d, out)
        : null
  if (!scan) return out
  const reasons = await spared(scan.found, table, d, true, scan)
  for (const row of scan.found) {
    const why = reasons.get(row.pid)
    if (why) {
      bump(out.spared, why)
      out.sparedRows.push(row)
    } else out.rows.push(row)
  }
  return out
}

/**
 * May `row`, a group leader, be signalled as a group? Only when every readable member of the group is ours (`ours`: tracked or marked).
 * A member whose environment cannot be read is not counted against it (Linux); on macOS nothing can be read, so any other member is.
 */
export async function groupSignalOk(
  row: ProcessRow,
  table: ProcessRow[],
  ours: ReadonlySet<number>,
  d: MarkDeps,
): Promise<boolean> {
  for (const m of table) {
    if (m.pgid !== row.pgid || m.pid === row.pid || ours.has(m.pid)) continue
    if (d.platform !== 'linux') return false
    if ((await asafe(() => d.readEnviron(m.pid))) !== null) return false
  }
  return true
}
