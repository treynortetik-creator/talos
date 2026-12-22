// The servers the owner switched off (mcp-off.ts) are denied at the next launch (`deniedMcpServers`), so the SDK stops reporting them: they
// would vanish from the Tools tab and `/mcp enable <name>` would find no such server. This adds them back, from Talos's own records, as off.
// A server switched on again while the session runs was never started by it: it is kept, in memory and per session, and listed as `pending`
// ("Starting") until the session, restarted, reports it itself. A restart is a new query, so its set starts empty on its own.
// A tool added from the app and then removed is in no list at all: the names that were added tools are kept per session, to drop those.
import { readAddedMcp } from './mcp-added/store.ts'
import { readMcpOff } from './mcp-off.ts'

type Listed = { name: string; status: string; scope?: string }

const SETS = new WeakMap<object, Set<string>>()

/** The names switched on since this session's query started and not started by it yet. The key is the session's query: one set per session. */
export function startingOf(session: object): Set<string> {
  const have = SETS.get(session)
  if (have) return have
  const s = new Set<string>()
  SETS.set(session, s)
  return s
}

// keyed by the session's `starting` set: the names this session has seen as tools added from the app
const WAS_ADDED = new WeakMap<Set<string>, Set<string>>()

function noteAdded(starting: Set<string>, names: readonly string[], added: ReadonlySet<string>): Set<string> {
  const seen = WAS_ADDED.get(starting) ?? new Set<string>()
  WAS_ADDED.set(starting, seen)
  for (const n of names) if (added.has(n)) seen.add(n)
  return seen
}

const LAUNCHED = new WeakMap<object, readonly string[]>()

/**
 * The names the session's query was launched with switched off (mcp-off.json then), kept per session. Another session's `/mcp enable` takes
 * a name out of the shared file, but this session never started that server: it stays listed (Off, or Starting once enabled) until it restarts.
 * Read on the first call for the session; the runner calls it right after launch so the first call is that of the launch.
 */
export function launchOffOf(session: object, home: string | undefined): readonly string[] {
  const have = LAUNCHED.get(session)
  if (have) return have
  const names = home ? readMcpOff(home) : []
  LAUNCHED.set(session, names)
  // pinned at launch too: a tool can be removed before the list is first read
  if (home && names.length > 0)
    noteAdded(startingOf(session), names, new Set(readAddedMcp(home).servers.map((s) => s.name)))
  return names
}

/**
 * `list` (what the SDK reports) with every switched-off server it does not report added as `disabled`, and every one of `starting` as
 * `pending`, and every one of `launched` (off when this session started) that is no longer off and still not reported as `pending` too.
 * A server the SDK lists stays as it is, and leaves `starting`; so does one switched off again, and an added tool since removed.
 */
export function withOffServers<T extends Listed>(
  list: readonly T[],
  home: string | undefined,
  starting: Set<string>,
  launched: readonly string[] = [],
): (T | Listed)[] {
  const reported = (n: string) => list.some((m) => m.name === n)
  const off = home ? readMcpOff(home) : []
  for (const n of [...starting]) if (reported(n) || off.includes(n)) starting.delete(n)
  if (off.length === 0 && starting.size === 0 && launched.length === 0) return [...list]
  const tools = home ? readAddedMcp(home) : undefined
  const added = new Set(tools?.servers.map((s) => s.name))
  const seen = noteAdded(starting, [...off, ...starting, ...launched], added)
  // a tool list that did not read whole says nothing about what was removed
  const whole = tools !== undefined && !tools.unreadable && tools.dropped === 0
  // a removal clears the off name, so a name switched off that is no added tool is another server's: forget the old tool
  if (whole) for (const n of off) if (!added.has(n)) seen.delete(n)
  const removed = (n: string) => whole && seen.has(n) && !added.has(n)
  for (const n of [...starting]) if (removed(n)) starting.delete(n)
  const gone = off.filter((n) => !reported(n))
  const later = launched.filter((n) => !reported(n) && !off.includes(n) && !starting.has(n) && !removed(n))
  if (gone.length === 0 && starting.size === 0 && later.length === 0) return [...list]
  const row = (name: string, status: string): Listed => ({
    name,
    status,
    ...(added.has(name) ? { scope: 'added' } : {}),
  })
  return [...list, ...gone.map((n) => row(n, 'disabled')), ...[...starting, ...later].map((n) => row(n, 'pending'))]
}
