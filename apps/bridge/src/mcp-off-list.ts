// The servers the owner switched off (mcp-off.ts) are denied at the next launch (`deniedMcpServers`), so the SDK stops reporting them: they
// would vanish from the Tools tab and `/mcp enable <name>` would find no such server. This adds them back, from Talos's own records, as off.
// A server switched on again while the session runs was never started by it: it is kept, in memory and per session, and listed as `pending`
// ("Starting") until the session, restarted, reports it itself. A restart is a new query, so its set starts empty on its own.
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

/**
 * `list` (what the SDK reports) with every switched-off server it does not report added as `disabled`, and every one of `starting` as
 * `pending`, and every one of `launched` (off when this session started) that is no longer off and still not reported as `pending` too.
 * A server the SDK lists stays as it is, and leaves `starting`; so does one switched off again.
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
  const gone = off.filter((n) => !reported(n))
  const later = launched.filter((n) => !reported(n) && !off.includes(n) && !starting.has(n))
  if (gone.length === 0 && starting.size === 0 && later.length === 0) return [...list]
  const added = new Set(home ? readAddedMcp(home).servers.map((s) => s.name) : [])
  const row = (name: string, status: string): Listed => ({
    name,
    status,
    ...(added.has(name) ? { scope: 'added' } : {}),
  })
  return [...list, ...gone.map((n) => row(n, 'disabled')), ...[...starting, ...later].map((n) => row(n, 'pending'))]
}
