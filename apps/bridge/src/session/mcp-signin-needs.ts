// Which MCP servers of one run of Main need a sign-in. Main's host reads the session's status after init and after a reconnect and writes
// this file (mcp-signin-files.ts, a file no session can read); the bridge reads it to raise one "Sign in to <name>" card per server.
// `epoch` is the one in Main's live file: each turn and each restart of Main is a new one.
// A name and the server's configured host only: never a sign-in address.
import { join } from 'node:path'
import { readJsonFile, snapshotWriter, writeFileAtomic, writeJsonAtomic } from '../fsutil.ts'
import { MCP_SIGNIN_NEEDS_FILE, MCP_SIGNIN_THREAD_NEEDS_FILE } from '../mcp-signin-files.ts'

export type McpNeed = { name: string; host?: string }
/** `unsettled`: servers that neither need a sign-in nor are connected (still connecting, failed): nothing is known of them yet. */
export type McpNeeds = { epoch: string; at: number; servers: McpNeed[]; unsettled?: string[] }

const save = snapshotWriter()
const MAX_SERVERS = 50
const HOST_MAX = 120

/** The host part of a configured server address (http or https), or undefined. Never the path or the query. */
export function configuredHost(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined
    return u.host.length > 0 && u.host.length <= HOST_MAX ? u.host : undefined
  } catch {
    return undefined
  }
}

/** The needs-auth servers of a status list, with each one's configured host when the status gives a url. */
export function needsOf(list: { name: string; status: string; config?: unknown }[]): McpNeed[] {
  return list
    .filter((m) => m.status === 'needs-auth' && typeof m.name === 'string')
    .slice(0, MAX_SERVERS)
    .map((m) => {
      const cfg = m.config as { url?: unknown } | null | undefined
      const host = configuredHost(cfg && typeof cfg === 'object' ? cfg.url : undefined)
      return { name: m.name, ...(host ? { host } : {}) }
    })
}

export const unsettledOf = (list: { name: string; status: string }[]): string[] =>
  list
    .filter((m) => m.status !== 'needs-auth' && m.status !== 'connected' && typeof m.name === 'string')
    .slice(0, MAX_SERVERS)
    .map((m) => m.name)

export function writeMcpNeeds(home: string, needs: McpNeeds): void {
  save(
    join(home, MCP_SIGNIN_NEEDS_FILE),
    needs.at,
    (at) => `${JSON.stringify({ ...needs, at }, null, 2)}\n`,
    (path, data) => writeFileAtomic(path, data, 0o600, { stem: true }),
  )
}

/** The list, or undefined when absent or not shaped as written. */
export function readMcpNeeds(home: string): McpNeeds | undefined {
  const f = readJsonFile<Partial<McpNeeds>>(join(home, MCP_SIGNIN_NEEDS_FILE))
  if (!f || typeof f.epoch !== 'string' || typeof f.at !== 'number' || !Array.isArray(f.servers)) return undefined
  const servers: McpNeed[] = []
  for (const s of f.servers.slice(0, MAX_SERVERS)) {
    const x = s as Partial<McpNeed> | null
    if (!x || typeof x.name !== 'string') continue
    servers.push({
      name: x.name,
      ...(typeof x.host === 'string' && x.host.length <= HOST_MAX ? { host: x.host } : {}),
    })
  }
  const held = Array.isArray(f.unsettled) ? f.unsettled.slice(0, MAX_SERVERS) : []
  return { epoch: f.epoch, at: f.at, servers, unsettled: held.filter((n): n is string => typeof n === 'string') }
}

/** What the threads' sessions reported: thread id -> the names of the servers that need a sign-in. Names only, never an address. */
export type McpThreadNeeds = Record<string, string[]>
const MAX_THREADS = 200

/** A thread runner's report for one thread (an empty list clears it). One writer: the supervisor's runner, in one process. */
export function writeThreadNeeds(home: string, thread: string, names: string[]): void {
  const all = readThreadNeeds(home)
  const mine = names.slice(0, MAX_SERVERS)
  if (JSON.stringify(all[thread] ?? []) === JSON.stringify(mine)) return
  if (mine.length === 0) delete all[thread]
  else all[thread] = mine
  writeJsonAtomic(join(home, MCP_SIGNIN_THREAD_NEEDS_FILE), all, 0o600, { stem: true })
}

export function readThreadNeeds(home: string): McpThreadNeeds {
  const f = readJsonFile<unknown>(join(home, MCP_SIGNIN_THREAD_NEEDS_FILE))
  const out: McpThreadNeeds = {}
  if (!f || typeof f !== 'object' || Array.isArray(f)) return out
  for (const [id, v] of Object.entries(f).slice(0, MAX_THREADS))
    if (Array.isArray(v)) out[id] = v.filter((n): n is string => typeof n === 'string').slice(0, MAX_SERVERS)
  return out
}
