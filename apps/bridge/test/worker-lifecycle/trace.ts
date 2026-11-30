// The golden trace of a thread-session scenario (worker lifecycle step 1, C1): what the lifecycle DID, in order, as the host could see
// it, with everything that varies by machine or run taken out. A scenario here is a scripted case on a fake host and a fake clock
// (nothing real runs, no real thread, path or prompt: the fixtures are `trip`, `/home/alex/...`, counter ids). The goldens in
// traces/*.jsonl were made from the OLD engine (WorkerManager) before it moved; the same scenarios replayed through the module must
// equal them, byte for byte. A golden is never regenerated to make a test pass: a deliberate change is asked for first.
//
// Format, one line per scenario in traces/<top describe>.jsonl: {"name": "<describe > ... > test>", "events": [...]}. Each event is an
// array whose first element is its kind:
//   ['tick']                      a pass of the heartbeat ended (a marker: effects before it happened in it)
//   ['audit', event, fields]      the lifecycle's own log line
//   ['post', thread, text, out]   a system row the lifecycle sent into a thread, and what the post answered
//   ['plan', {...}]               a start asked its plan (session id, resume, nonce, resumeTurn, reaps so far)
//   ['reap', nonce, notBeforeBootMs]
//   ['host', thread, call, ...args]  a call on a worker's pane: start (the launch), signal, close, detach, text, enter, key, backspaces
//   ['file', {supervisor?, threads}]  workers.json after a pass: the supervisor part and only the thread entries that changed
// Run with TALOS_WORKER_TRACE=write to write the goldens from the scenarios; the default is to compare against them.
import { describe as bunDescribe, it as bunIt, expect } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type TraceEvent = unknown[]
type Line = { name: string; events: TraceEvent[] }

const TRACES = join(dirname(fileURLToPath(import.meta.url)), 'traces')
const WRITE = process.env.TALOS_WORKER_TRACE === 'write'
// The goldens are what the OLD engine did. The module must never write its own: writing needs a checkout of the old engine, said so.
if (WRITE && process.env.TALOS_WORKER_TRACE_OLD_ENGINE !== '1')
  throw new Error(
    'TALOS_WORKER_TRACE=write rewrites the goldens, which are the OLD engine’s: set TALOS_WORKER_TRACE_OLD_ENGINE=1 on a checkout of it',
  )
const active: TraceRecorder[] = []

// bun has no way to ask for the running test's name: describe and it from here keep it (a scenario file imports these two).
const stack: string[] = []
let current = ''
export function describe(name: string, fn: () => void): void {
  bunDescribe(name, () => {
    stack.push(name)
    try {
      fn()
    } finally {
      stack.pop()
    }
  })
}
type Body = () => unknown
/** Scenarios skipped on this machine (it.skipIf): their goldens are not compared here, and that is allowed. */
const skipped = new Set<string>()
function register(reg: typeof bunIt | typeof bunIt.skip, name: string, fn: Body, timeout?: number): void {
  const full = [...stack, name].join(' > ')
  if (reg !== bunIt) skipped.add(full)
  reg(
    name,
    async () => {
      current = full
      await fn()
    },
    timeout,
  )
}
export const it = Object.assign((name: string, fn: Body, timeout?: number) => register(bunIt, name, fn, timeout), {
  skipIf: (skip: boolean) => (name: string, fn: Body, timeout?: number) =>
    register(skip ? bunIt.skip : bunIt, name, fn, timeout),
})
const written = new Map<string, Line[]>()
const seenNames = new Map<string, number>()

export class TraceRecorder {
  readonly events: TraceEvent[] = []
  private readonly seenEntries = new Map<string, string>()
  private seenSupervisor = ''
  constructor(readonly home: string) {
    active.push(this)
  }
  add(e: TraceEvent): void {
    this.events.push(e)
  }
  /** After a pass: a marker, and what workers.json says that it did not say before. */
  tick(workersJson: string | null): void {
    const changed = this.changed(workersJson)
    if (changed !== null) this.add(['file', changed])
    this.add(['tick'])
  }
  /** What workers.json says that it did not say before; null when nothing. */
  private changed(raw: string | null): unknown {
    if (raw === null) return null
    let parsed: { supervisor?: Record<string, unknown>; threads?: Record<string, unknown> }
    try {
      parsed = JSON.parse(raw)
    } catch {
      return 'unreadable'
    }
    const { heartbeat_at: _beat, ...sup } = parsed.supervisor ?? {}
    const supText = JSON.stringify(sup)
    const out: { supervisor?: unknown; threads?: Record<string, unknown> } = {}
    if (supText !== this.seenSupervisor) {
      this.seenSupervisor = supText
      out.supervisor = sup
    }
    for (const [id, e] of Object.entries(parsed.threads ?? {})) {
      const text = JSON.stringify(e)
      if (this.seenEntries.get(id) === text) continue
      this.seenEntries.set(id, text)
      out.threads = { ...out.threads, [id]: e }
    }
    return out.supervisor === undefined && out.threads === undefined ? null : out
  }
}

/**
 * The scenario's own home taken out, then the machine's temp folder: both the folder as `tmpdir()` says it and as `realpath` says it
 * (on a Mac the first is /var/folders/.../T and the second /private/var/folders/.../T, and scenarios use both), the longer first so
 * the short one never leaves a `/private` in front of a mask. Each temp folder under it is numbered by first appearance.
 */
export function maskMachine(text: string, o: { home: string; tmp: string; realTmp: string }): string {
  const tmps = new Map<string, string>()
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const roots = [...new Set([o.realTmp, o.tmp])].sort((a, b) => b.length - a.length)
  const masked = text.split(JSON.stringify(o.home).slice(1, -1)).join('<HOME>')
  return masked.replace(new RegExp(`(?:${roots.map(escapeRe).join('|')})/[^/"\\\\ ]+`, 'g'), (m) => {
    if (!tmps.has(m)) tmps.set(m, `<TMP:${tmps.size + 1}>`)
    return tmps.get(m) as string
  })
}

/** The text of the events with the machine and the run taken out: the temp folders, the nonces. */
function clean(events: TraceEvent[], home: string): TraceEvent[] {
  const nonces = new Map<string, string>()
  let text = maskMachine(JSON.stringify(events), { home, tmp: tmpdir(), realTmp: realpathSync(tmpdir()) })
  // a temp file's random suffix, and the random id a dialog card gets
  const ids = new Map<string, string>()
  text = text.replace(/\.[a-z0-9]{6,12}\.tmp/g, '.<rand>.tmp')
  text = text.replace(/"id":"([A-Za-z0-9_-]{22})"/g, (_m, id: string) => {
    if (!ids.has(id)) ids.set(id, `<id:${ids.size + 1}>`)
    return `"id":"${ids.get(id)}"`
  })
  text = text.replace(/[0-9a-f]{32,}/g, (m) => {
    if (!nonces.has(m)) nonces.set(m, `<hex:${nonces.size + 1}>`)
    return nonces.get(m) as string
  })
  for (const bad of [process.env.HOME ?? '/nonexistent-home', '/Users/', 'treynor'])
    if (bad && text.includes(bad))
      throw new Error(
        `a trace holds a real path or name (${bad.slice(0, 8)}...): scenarios use synthetic fixtures only`,
      )
  return JSON.parse(text) as TraceEvent[]
}

/** For a test file that has no golden: drops what its scenarios recorded. */
export function discardTraces(): void {
  active.splice(0)
}

/** Call from an afterEach: compares the test's traces with the golden, or collects them to write. */
export function checkTraces(): void {
  const full = current
  const recs = active.splice(0)
  if (recs.length === 0) return
  const top = full.split(' > ')[0] ?? full
  const file = join(TRACES, `${slug(top)}.jsonl`)
  recs.forEach((r, i) => {
    const key = recs.length > 1 ? `${full} #${i + 1}` : full
    const n = (seenNames.get(`${file}\0${key}`) ?? 0) + 1
    seenNames.set(`${file}\0${key}`, n)
    const name = n > 1 ? `${key} @${n}` : key
    // a lifecycle that tries a move WORKER_TRANSITIONS does not allow is a bug in whatever scenario hits it
    if (r.events.some((e) => e[0] === 'audit' && e[1] === 'worker_bug'))
      throw new Error(`"${name}": the lifecycle tried an illegal move (worker_bug)`)
    const line: Line = { name, events: clean(r.events, r.home) }
    if (WRITE) {
      const lines = written.get(file) ?? []
      lines.push(line)
      written.set(file, lines)
    } else compare(file, line)
  })
}

const goldenCache = new Map<string, Map<string, string>>()
/** The goldens this run compared, as `file|||name`. */
const compared = new Set<string>()
function compare(file: string, line: Line): void {
  let golden = goldenCache.get(file)
  if (!golden) {
    golden = new Map()
    if (existsSync(file))
      for (const l of readFileSync(file, 'utf8').split('\n'))
        if (l) {
          const parsed = JSON.parse(l) as Line
          golden.set(parsed.name, JSON.stringify(parsed.events))
        }
    goldenCache.set(file, golden)
  }
  compared.add(`${file}|||${line.name}`)
  const want = golden.get(line.name)
  if (want === undefined)
    throw new Error(
      `no golden trace for "${line.name}" in ${file}: run with TALOS_WORKER_TRACE=write on the OLD engine`,
    )
  const got = JSON.stringify(line.events)
  if (got !== want) {
    const a = JSON.parse(want) as TraceEvent[]
    const at = line.events.findIndex((e, i) => JSON.stringify(e) !== JSON.stringify(a[i]))
    expect({ at, got: line.events[at] }).toEqual({ at, got: a[at] })
    expect(got).toBe(want)
  }
}

/** The golden names nothing compared: all but those of scenarios skipped on this machine (a skipped `name`, or its `name #n`). */
export function uncompared(names: string[], wasCompared: (name: string) => boolean, skip: Set<string>): string[] {
  return names.filter((n) => !wasCompared(n) && ![...skip].some((s) => n === s || n.startsWith(`${s} #`)))
}

/** True when the run was narrowed to some tests (-t): a golden not compared then proves nothing. */
const narrowed = () => process.argv.some((a) => a === '-t' || a.startsWith('--test-name-pattern'))

/**
 * Call from an afterAll. With TALOS_WORKER_TRACE=write, writes the goldens. Otherwise fails when a golden of a file this run
 * touched was never compared (a scenario renamed, dropped, skipped or made without a recorder would otherwise leave its golden
 * unread and the run green); scenarios skipped on this machine (it.skipIf) are the only ones allowed to go uncompared.
 */
export function flushTraces(): void {
  if (WRITE) {
    mkdirSync(TRACES, { recursive: true })
    for (const [file, lines] of written) writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
    written.clear()
    return
  }
  if (narrowed()) return
  const missed: string[] = []
  for (const [file, golden] of goldenCache)
    missed.push(...uncompared([...golden.keys()], (n) => compared.has(`${file}|||${n}`), skipped))
  goldenCache.clear()
  compared.clear()
  if (missed.length > 0)
    throw new Error(
      `${missed.length} golden trace(s) were never compared (a scenario renamed, dropped or skipped?): ${missed.slice(0, 3).join(' | ')}`,
    )
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
