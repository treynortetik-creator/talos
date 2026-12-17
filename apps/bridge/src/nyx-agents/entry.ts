// The `talos-nyx` MCP entry a launch gets for an approved agent, the rules around it, and what a session's start shows of it.
// The entry holds no token: Claude Code runs the headersHelper (header-helper.ts) at each connect, and the helper asks the live bridge.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { quoteWord, shellReadChar } from '../guards/command-line.ts'
import { inWritable, type TrustedBridge, tempRoots, trustedBridge } from '../guards/os-sandbox-folder.ts'
import { bridgeBunfig } from '../mcp-config.ts'
import { isApproved, type Seen, setSeen } from './files.ts'

export const NYX_SERVER = 'talos-nyx'
/** The entry's own name keeps it apart from a `nyx` server the owner added himself. */
export const NYX_DENY = `mcp__${NYX_SERVER}__*`
const TOOLS = ['nyx_search', 'nyx_open'] as const
export const NYX_ALLOW = TOOLS.map((t) => `mcp__${NYX_SERVER}__${t}`)
/** Main's launch file when the extra lock is off: one more `--mcp-config`, which adds to the servers Claude Code already has. */
export const NYX_MAIN_FILE = 'nyx-main.json'

/** The saved Nyx address (`memory.nyx_url`), read from the config file. */
export function savedNyxUrl(home: string): string | undefined {
  try {
    const u = (JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { memory?: { nyx_url?: unknown } }).memory
    return typeof u?.nyx_url === 'string' ? u.nyx_url : undefined
  } catch {
    return undefined
  }
}

/** The two read tools need no prompt for an approved agent (the whole point of approving it). */
export const nyxAllowRules = (home: string, scope: string): string[] => (isApproved(home, scope) ? NYX_ALLOW : [])

/**
 * Why the helper's own files cannot be trusted to run as written, or null. The same rule as the `talos-app` entry's check
 * (talosEntryProblem): the bun may not sit in a shared temp folder, and the bun, the bunfig and the helper must all be outside every
 * folder a session can write (`writable`; none given: only the shared temp folders count).
 */
export function nyxEntryProblem(
  trusted: TrustedBridge | null,
  writable: readonly string[],
  /** The other words the entry quotes: with all of them given, a null answer means `nyxEntry` can build the line. */
  more: { talosHome?: string; agent?: string; lock?: { launcher: string; cwd: string } } = {},
): string | null {
  if (!trusted) return "Talos can't confirm which bridge this computer runs (the guards aren't installed)."
  if (trusted.bunInTemp)
    return "Talos's program is in a shared temp folder, so Talos will not run Nyx's helper from it."
  const files = [
    ['bun', trusted.bun],
    ['bunfig', bridgeBunfig(trusted.bridgeDir)],
    ['helper', join(trusted.bridgeDir, 'src', 'nyx-agents', 'header-helper.ts')],
  ] as const
  for (const [what, f] of files)
    if (inWritable(f, writable))
      return `Talos's ${what} is in a folder a session can write, so Talos will not run Nyx's helper from it.`
  const quoted: [string, string | undefined][] = [
    ['lock launcher path', more.lock?.launcher],
    ['lock folder path', more.lock?.cwd],
    ['bun path', trusted.bun],
    ['bunfig path', files[1][1]],
    ['helper path', files[2][1]],
    ['Talos home path', more.talosHome],
    ['agent name', more.agent],
  ]
  for (const [what, w] of quoted) {
    const c = w === undefined ? undefined : shellReadChar(w)
    if (c !== undefined)
      return `Talos's ${what} has a character a shell reads (${JSON.stringify(c)}), so Talos will not run Nyx's helper from it.`
  }
  return null
}

/**
 * The entry for `agent`, or undefined when it is not approved, no address is saved or a word would be read by a shell (a plain space is quoted). `lock` is the
 * extra lock's launcher and folder: Claude Code runs the helper through them there, as it does for any locked helper.
 */
export function nyxEntry(o: {
  talosHome: string
  agent: string
  lock?: { launcher: string; cwd: string }
  trusted?: TrustedBridge | null
  /** The folders a session can write (a locked start's own list); none: the shared temp folders. */
  writable?: readonly string[]
}): Record<string, unknown> | undefined {
  const url = savedNyxUrl(o.talosHome)
  const trusted = o.trusted === undefined ? trustedBridge() : o.trusted
  if (!url || !trusted || !isApproved(o.talosHome, o.agent)) return undefined
  if (
    nyxEntryProblem(trusted, o.writable ?? tempRoots(), {
      talosHome: o.talosHome,
      agent: o.agent,
      ...(o.lock ? { lock: o.lock } : {}),
    })
  )
    return undefined
  let origin: string
  try {
    origin = new URL(url).origin
  } catch {
    return undefined
  }
  const words = [
    ...(o.lock ? [o.lock.launcher, o.lock.cwd, '--'] : []),
    trusted.bun,
    '--no-env-file',
    `--config=${bridgeBunfig(trusted.bridgeDir)}`,
    join(trusted.bridgeDir, 'src', 'nyx-agents', 'header-helper.ts'),
    '--home',
    o.talosHome,
    '--agent',
    o.agent,
  ]
  const quoted = words.map(quoteWord)
  if (quoted.includes(undefined)) return undefined
  return { type: 'http', url: `${origin}/mcp`, headersHelper: quoted.join(' ') }
}

const FAIL = {
  failed: 'The session could not connect to Nyx.',
  'needs-auth': 'Nyx did not accept the sign-in.',
} as const

/** `on` only when the session shows the server connected and the search tool in its tool list; anything else is `failed`, with words. */
export function readback(msg: object): Seen {
  const init = msg as { tools?: unknown; mcp_servers?: unknown }
  const tools = Array.isArray(init.tools) ? init.tools.filter((t): t is string => typeof t === 'string') : []
  const ours = tools
    .filter((t) => t.startsWith(`mcp__${NYX_SERVER}__`))
    .map((t) => t.slice(`mcp__${NYX_SERVER}__`.length))
  const server = (Array.isArray(init.mcp_servers) ? init.mcp_servers : []).find(
    (s): s is { name: string; status?: unknown } => (s as { name?: unknown } | null)?.name === NYX_SERVER,
  )
  if (!server) return { state: 'failed', why: 'The session started without Nyx.' }
  if (server.status === 'connected' && tools.includes(NYX_ALLOW[0] as string)) return { state: 'on', tools: ours }
  if (server.status === 'pending')
    return { state: 'pending', why: 'Added, not verified: the session was still connecting to Nyx.' }
  const why = FAIL[server.status as keyof typeof FAIL] ?? 'Nyx was not connected when the session started.'
  return { state: 'failed', why }
}

/** A session's start message: kept for an approved agent only, for the next look at the list. Never throws (a start must not fail on it). */
export function noteInit(home: string, agent: string, init: object): void {
  const m = init as { type?: unknown; subtype?: unknown }
  if (m.type !== 'system' || m.subtype !== 'init') return
  try {
    if (isApproved(home, agent)) setSeen(home, agent, readback(init))
  } catch {
    // the list shows "pending" for this agent
  }
}
