// Plan usage from every session on this Mac (the weekly figure went stale while main sat idle and its thread sessions did the
// work). The plan's limits are one pool, but each Claude Code session only learns the pool's figures from its OWN API responses,
// so an idle session's reading freezes. Every session's latest reading is kept with the time it was taken, and the newest one per
// limit kind is what the app and the usage governor see. A reading whose window has reset (its `resets_at` has passed) is dropped.
//
// A thread session (worker) records its reading through its status line: the worker's own `--settings` file sets `statusLine`
// to USAGE_RECORDER_PY (the same text in the Mac's WorkerUsage.swift; swift-parity.test.ts holds them equal), which writes the
// documented `rate_limits` object of the status-line JSON into `workers/<thread>/usage.json` with the time, and prints a short line.
// The bridge reads that file on its poll. Main's reading comes from the Talos mod (`$.session.usage()`), timed by the bridge.
//
// The same status line also gives the session's true context window (`context_window.context_window_size`). The recorder writes
// it to `workers/<thread>/context.json`, a file of its own: usage.json is written only when the status line has rate limits (a
// company seat may have none), and a status line from before the first reply has no window, which must never wipe the last good
// one. The bridge's context meter (router/worker-context.ts) uses it instead of guessing the window from the model's name.
import { type RateLimitT, SPEND_LIMIT_KIND, sessionStateFromStatusline, toIsoTs } from './session.ts'

/** The file a worker's status line writes, beside its settings file (`workers/<thread>/settings.json`). */
export const USAGE_FILE = 'usage.json'
export const workerUsagePath = (talosHome: string, threadId: string) => `${talosHome}/workers/${threadId}/${USAGE_FILE}`
/** The file beside it that holds the session's true context window (the recorder writes it, `windowFromContextFile` reads it). */
export const CONTEXT_FILE = 'context.json'
export const workerContextPath = (talosHome: string, threadId: string) =>
  `${talosHome}/workers/${threadId}/${CONTEXT_FILE}`
/** The window sizes the recorder writes and the bridge believes: a whole number of tokens, 1,000 to 20,000,000. */
export const CONTEXT_WINDOW_MIN = 1_000
export const CONTEXT_WINDOW_MAX = 20_000_000
/** A usage file bigger than this is not read (the recorder writes well under 1 KB). */
export const USAGE_FILE_MAX_BYTES = 16 * 1024
/** A reading stamped further ahead of the Mac's clock than this is refused: nothing real is taken in the future. */
export const USAGE_FUTURE_SKEW_MS = 60_000
/** The usage governor treats a reading older than this as no reading (as it treats a missing one: it never blocks). */
export const GOVERNOR_READING_MAX_AGE_MS = 30 * 60_000

/**
 * The status-line program a worker runs (`python3 -I -c <this> <usage file>`). It reads the status-line JSON on stdin, keeps
 * only `rate_limits` (at most six windows, each `used_percentage` and `resets_at` when they are finite numbers under 1e15 in size (json.dump would write NaN and Infinity as bare words, which is not JSON); the `spend_limit` window
 * also `used_usd` and `limit_usd` under the same rule and `period` when daily, weekly or monthly) and the session id,
 * writes them with `at` (epoch seconds) through a temporary file and a rename, and prints "<model> | 7d: N%". When the status line
 * names a context window (a whole number, 1,000 to 20,000,000) and a session id, it writes `{v, session_id, window, at}` to
 * `context.json` beside the usage file the same way. It exits 0 on
 * anything, so a bad input leaves the last good file and an empty line. No backslash and no single quote in it: it travels in
 * a single-quoted shell word and in a Swift string literal unchanged.
 */
export const USAGE_RECORDER_PY = `import json, os, sys, time
def num(v):
    return type(v) in (int, float) and -1e15 < v < 1e15
def main():
    p = sys.argv[1]
    try:
        d = json.loads(sys.stdin.read(1048576) or "{}")
    except Exception:
        d = {}
    if not isinstance(d, dict):
        d = {}
    sid = str(d.get("session_id") or "")[:64]
    r = d.get("rate_limits")
    if isinstance(r, dict) and r:
        keep = {}
        for k, w in list(r.items())[:6]:
            if isinstance(k, str) and len(k) <= 24 and isinstance(w, dict):
                keep[k] = {x: w[x] for x in ("used_percentage", "resets_at") if num(w.get(x))}
                if k == "spend_limit":
                    keep[k].update({x: w[x] for x in ("used_usd", "limit_usd") if num(w.get(x))})
                    if w.get("period") in ("daily", "weekly", "monthly"):
                        keep[k]["period"] = w["period"]
        try:
            t = "%s.%d.tmp" % (p, os.getpid())
            with open(t, "w") as f:
                json.dump({"v": 1, "session_id": sid, "at": time.time(), "rate_limits": keep}, f)
            os.replace(t, p)
        except Exception:
            pass
    c = d.get("context_window")
    n = c.get("context_window_size") if isinstance(c, dict) else None
    if sid and type(n) is int and 1000 <= n <= 20000000:
        q = os.path.join(os.path.dirname(p), "context.json")
        try:
            t = "%s.%d.tmp" % (q, os.getpid())
            with open(t, "w") as f:
                json.dump({"v": 1, "session_id": sid, "window": n, "at": time.time()}, f)
            os.replace(t, q)
        except Exception:
            pass
    name = ""
    m = d.get("model")
    if isinstance(m, dict) and isinstance(m.get("display_name"), str):
        kept = "".join(c if c.isascii() and (c.isalnum() or c in ".()+-") else " " for c in m["display_name"][:400])
        kept = " ".join(kept.split())
        while kept and not kept[0].isalnum():
            kept = kept[1:]
        name = kept[:8].rstrip(" .")
    if not name:
        print("Talos")
        return
    out = "Talos: " + name
    try:
        n = min(100, max(0, int(round(float(r["seven_day"]["used_percentage"])))))
        out = out + " | 7d: %d%%" % n
    except Exception:
        pass
    print(out)
try:
    main()
except Exception:
    pass`

const shq = (v: string) => `'${v.replaceAll("'", "'\\''")}'`

/**
 * The worker's `statusLine.command`: the recorder run by the python3 its permission hook uses (absolute), in an emptied
 * environment and isolated with -I, so nothing of the session's environment picks what runs. WorkerSpec.swift builds the same.
 */
export const usageRecorderCommand = (python: string, usageFile: string) =>
  `exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=en_US.UTF-8 ${shq(python)} -I -c ${shq(USAGE_RECORDER_PY)} ${shq(usageFile)}`

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export type UsageFileResult = { ok: true; readings: RateLimitT[] } | { ok: false; reason: string }

/** What both files share: an object, for the launched session, with a time (the earlier of its `at` and its mtime) not ahead of the clock. */
function fileHead(
  raw: unknown,
  o: { sessionId: string; nowMs: number; mtimeMs?: number },
): { ok: true; raw: Record<string, unknown>; sid: string; at: number } | { ok: false; reason: string } {
  if (!isObj(raw)) return { ok: false, reason: 'not an object' }
  const sid = typeof raw.session_id === 'string' ? raw.session_id.toLowerCase() : ''
  if (!sid || sid !== o.sessionId.toLowerCase()) return { ok: false, reason: 'another session' }
  const atIso = toIsoTs(raw.at)
  if (!atIso) return { ok: false, reason: 'no time' }
  let at = Date.parse(atIso)
  if (o.mtimeMs !== undefined && Number.isFinite(o.mtimeMs)) at = Math.min(at, o.mtimeMs)
  if (!Number.isFinite(at) || at > o.nowMs + USAGE_FUTURE_SKEW_MS)
    return { ok: false, reason: 'time ahead of the clock' }
  return { ok: true, raw, sid, at }
}

/**
 * The readings in a worker's usage file. They count only for the session the bridge launched in that thread (`sessionId`, from
 * workers.json): a file left by an earlier session, or naming another, gives none. The time is the earlier of the file's own
 * `at` and its modification time, and one ahead of the clock is refused. A window may carry its own `at` (epoch seconds, when that
 * window was last reported); its time is then the earliest of the three, so a rewrite of the file never makes an old window newer. The windows are read by the status-line parser, so an
 * odd window loses itself (or its percent), never the others.
 */
export function readingsFromUsageFile(
  raw: unknown,
  o: { sessionId: string; nowMs: number; mtimeMs?: number },
): UsageFileResult {
  const head = fileHead(raw, o)
  if (!head.ok) return head
  const { sid, at, raw: file } = head
  const asOf = new Date(at).toISOString()
  const parsed = sessionStateFromStatusline({ session_id: sid, rate_limits: file.rate_limits }, { at: asOf })
  if (!parsed.ok) return { ok: false, reason: parsed.reason }
  // a file the SDK runner wrote says so (the pane's recorder never writes `source`)
  const source = file.source === 'sdk' ? ({ source: 'sdk' } as const) : {}
  const windows = isObj(file.rate_limits) ? file.rate_limits : {}
  const readings: RateLimitT[] = []
  for (const r of parsed.state.rate_limits) {
    // a window may carry the time it was last reported (`at`, epoch seconds: the SDK runner writes it); it counts when earlier
    const w = windows[r.kind]
    const own = isObj(w) ? Date.parse(toIsoTs(w.at) ?? '') : Number.NaN
    if (Number.isFinite(own) && own > o.nowMs + USAGE_FUTURE_SKEW_MS)
      return { ok: false, reason: 'time ahead of the clock' }
    const t = Number.isFinite(own) ? Math.min(own, at) : at
    readings.push({ ...r, ...source, as_of: new Date(t).toISOString() })
  }
  return { ok: true, readings }
}

export type ContextFileResult = { ok: true; window: number } | { ok: false; reason: string }

/**
 * The context window in a worker's `context.json`, on usage.json's rules: it counts only for the session the bridge launched in
 * that thread, its time (the earlier of its own `at` and its modification time) must not be ahead of the clock, and the size must
 * be a whole number inside the recorder's bounds. The caller refuses an oversized file or a link before it reads one.
 */
export function windowFromContextFile(
  raw: unknown,
  o: { sessionId: string; nowMs: number; mtimeMs?: number },
): ContextFileResult {
  const head = fileHead(raw, o)
  if (!head.ok) return head
  const { sid, at, raw: file } = head
  const w = file.window
  if (typeof w !== 'number' || !Number.isInteger(w) || w < CONTEXT_WINDOW_MIN || w > CONTEXT_WINDOW_MAX)
    return { ok: false, reason: 'bad window' }
  return { ok: true, window: w }
}

const asOfMs = (r: RateLimitT) => {
  const t = r.as_of === undefined ? Number.NaN : Date.parse(r.as_of)
  return Number.isFinite(t) ? t : Number.NEGATIVE_INFINITY
}

/**
 * The newest reading per limit kind across `sources` (a reading with no time loses to any with one; of two equally new, the
 * higher percent stays, so a duplicate can never lower a figure). A reading whose `resets_at` has passed is dropped first: its window rolled over. With `maxAgeMs`, a timed reading older
 * than that is dropped too (one with no time is kept: its age is not known). At most six kinds, in the order first seen.
 */
export function newestReadings(
  sources: ReadonlyArray<readonly RateLimitT[]>,
  nowMs: number,
  opts: { maxAgeMs?: number } = {},
): RateLimitT[] {
  const best = new Map<string, RateLimitT>()
  const withDollars: RateLimitT[] = []
  for (const list of sources)
    for (const r of list) {
      if (r.resets_at !== undefined) {
        const reset = Date.parse(r.resets_at)
        if (Number.isFinite(reset) && reset <= nowMs) continue
      }
      const t = asOfMs(r)
      if (opts.maxAgeMs !== undefined && t !== Number.NEGATIVE_INFINITY && nowMs - t > opts.maxAgeMs) continue
      if (hasDollars(r) && r.resets_at !== undefined) withDollars.push(r)
      const had = best.get(r.kind)
      const ht = had ? asOfMs(had) : Number.NEGATIVE_INFINITY
      if (!had || t > ht || (t === ht && (r.percent ?? -1) > (had.percent ?? -1))) best.set(r.kind, r)
    }
  // The dollars of the company spend limit lag its percent (the gateway's estimate is minutes older), so a newer reading with only a
  // percent keeps the dollars known for the same period (the same `resets_at`), taken from the newest reading that has them.
  const won = best.get(SPEND_LIMIT_KIND)
  if (won && !hasDollars(won) && won.resets_at !== undefined) {
    let donor: RateLimitT | undefined
    for (const d of withDollars)
      if (d.kind === SPEND_LIMIT_KIND && d.resets_at === won.resets_at && (!donor || asOfMs(d) > asOfMs(donor)))
        donor = d
    if (donor) best.set(SPEND_LIMIT_KIND, { ...won, ...pickDollars(donor) })
  }
  return [...best.values()].slice(0, 6)
}

const hasDollars = (r: RateLimitT) => r.used_usd !== undefined && r.limit_usd !== undefined
const pickDollars = (r: RateLimitT) => ({
  used_usd: r.used_usd as number,
  limit_usd: r.limit_usd as number,
  ...(r.period !== undefined ? { period: r.period } : {}),
})

/** `readings` without `as_of`, for a relay that does not list USAGE_AS_OF_FEATURE (its app refuses the field). */
export const withoutAsOf = (readings: readonly RateLimitT[]): RateLimitT[] => readings.map(({ as_of: _a, ...r }) => r)

/** `readings` without the spend fields, for a relay that does not list USAGE_SPEND_FEATURE (its app refuses them). */
export const withoutSpend = (readings: readonly RateLimitT[]): RateLimitT[] =>
  readings.map(({ used_usd: _u, limit_usd: _l, period: _p, ...r }) => r)

/** `readings` without `source`: what every frame to a relay carries (the field is the bridge's own; an older app refuses it). */
export const withoutSource = (readings: readonly RateLimitT[]): RateLimitT[] =>
  readings.map(({ source: _s, ...r }) => r)

const PLAN_LIMIT_IDS: Readonly<Record<string, string>> = { five_hour: 'session', seven_day: 'weekly' }
const WEEKLY_KIND_PREFIX = 'seven_day_'
const WEEKLY_ID_PREFIX = 'weekly_'

/**
 * The id an SDK usage window (`SdkLimitWindow.id`, sdk-host.ts) has for a reading's `kind`: five_hour is `session`, seven_day is
 * `weekly`, seven_day_<model> is `weekly_<model>`, and any other kind (spend_limit, extra) keeps its name.
 */
export const limitIdOfKind = (kind: string): string =>
  PLAN_LIMIT_IDS[kind] ??
  (kind.startsWith(WEEKLY_KIND_PREFIX) ? `${WEEKLY_ID_PREFIX}${kind.slice(WEEKLY_KIND_PREFIX.length)}` : kind)

/** The reading kind of an SDK window id: the inverse of limitIdOfKind. */
export const kindOfLimitId = (id: string): string => {
  for (const [kind, windowId] of Object.entries(PLAN_LIMIT_IDS)) if (windowId === id) return kind
  return id.startsWith(WEEKLY_ID_PREFIX) ? `${WEEKLY_KIND_PREFIX}${id.slice(WEEKLY_ID_PREFIX.length)}` : id
}
