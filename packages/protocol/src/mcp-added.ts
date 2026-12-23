// Tools the owner added from the app ("Add a tool"): a Talos-owned list of servers, each by name with either a command (stdio) or a
// web address (http). The bridge keeps the list in its own folder and hands it to Main; it never writes Claude's own config files.
// The request is an owner frame answered on the bridge's read queue (like agents_md.*): the relay passes it to the Mac and the answer
// back to the asking socket, and stores or replays neither. A secret (a header, an env value, an OAuth client secret) travels only
// inside the signed `add` or `import` request, never in an answer: the answer names each tool and says whether it holds any secret.
import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { Ulid } from './ids.ts'
import { redact } from './redact.ts'
import { MCP_NEVER_OPEN, WORKER_MCP_APP } from './worker-mcp.ts'

/** The Mac answers `mcp_added.request` (a live main bridge): the app offers "Add a tool" only then. */
export const MCP_ADDED_FEATURE = 'mcp-added/1'
/** The list's file in the Talos home: a session may not read or write it (the guards and the OS sandbox name it). */
export const MCP_ADDED_FILE = 'mcp-added.json'
/** The most tools the list holds, and the most one answer lists. */
export const MCP_ADDED_MAX = 50
export const MCP_ADDED_CANDIDATES_MAX = 100
/** Bounds on one tool's fields (a request is untrusted input). */
export const MCP_ADDED_FIELD_MAX = 2000
export const MCP_ADDED_ARGS_MAX = 50
export const MCP_ADDED_VARS_MAX = 30

/** Servers Talos starts itself: a name an added tool may not take. Compared lower-cased. */
const RESERVED = new Set<string>([WORKER_MCP_APP, 'talos-nyx', ...MCP_NEVER_OPEN].map((n) => n.toLowerCase()))

/** A name Claude Code can use in a tool prefix: letters, digits, `-` and `_`, up to 64. */
export const McpAddedName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, 'letters, digits, - and _, up to 64')
  .refine((n) => !RESERVED.has(n.toLowerCase()), 'that name is one Talos keeps for itself')

/** A header name is an RFC 7230 token; an environment name is a shell-style identifier. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
export const isHeaderName = (n: string) => HEADER_NAME.test(n)
export const isEnvName = (n: string) => ENV_NAME.test(n)

/** A value that reaches a header line or a process environment: a CR, LF, NUL or any other control character would split or end it. */
export const hasControlChar = (t: string) => [...t].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
const VarValue = z
  .string()
  .max(MCP_ADDED_FIELD_MAX)
  .refine((v) => !hasControlChar(v), 'no line breaks or other control characters')
const varsOf = (name: RegExp) =>
  z
    .record(z.string().regex(name).max(200), VarValue)
    .refine((r) => Object.keys(r).length <= MCP_ADDED_VARS_MAX, 'too many')
const HeaderVars = varsOf(HEADER_NAME)
const EnvVars = varsOf(ENV_NAME)

// `${NAME}`, `${NAME:-default}` and `${env:NAME}` are expanded by Claude Code when a session starts.
const ENV_REFERENCE = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g

/** Whether `text` is an http(s) address once its `${VAR}` references are filled in (a leading one may supply the scheme). */
export function isWebAddress(text: string): boolean {
  const url = text.trim()
  if (url.length === 0 || url.length > MCP_ADDED_FIELD_MAX || /\s/.test(url) || hasControlChar(url)) return false
  if (url.search(ENV_REFERENCE) === 0) return true
  // a port needs digits, but a numeric last host label (`mcp.0`) is read as a bad IPv4
  const filled = url.replace(ENV_REFERENCE, (_m, at: number) => (/:\d*$/.test(url.slice(0, at)) ? '0' : 'x'))
  try {
    const u = new URL(filled)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.length > 0
  } catch {
    return false
  }
}

/** The port of the sign-in's local redirect address (`claude mcp add --callback-port`). */
export const McpAddedCallbackPort = z.number().int().min(1).max(65535)

/** The id of an OAuth client registered beforehand (`claude mcp add --client-id`). */
export const McpAddedClientId = z.string().min(1).max(500)

/** A registered client, a fixed redirect port, or both: a port alone is a server that registers its client itself. */
export const McpAddedOauth = z
  .strictObject({
    client_id: McpAddedClientId.optional(),
    client_secret: z.string().max(MCP_ADDED_FIELD_MAX).optional(),
    callback_port: McpAddedCallbackPort.optional(),
  })
  .refine((o) => o.client_id !== undefined || o.callback_port !== undefined, 'a client id or a callback port')
  .refine((o) => o.client_secret === undefined || o.client_id !== undefined, 'a client secret needs its client id')

export const McpAddedStdio = z.strictObject({
  name: McpAddedName,
  type: z.literal('stdio'),
  command: z.string().trim().min(1).max(MCP_ADDED_FIELD_MAX),
  args: z.array(z.string().max(MCP_ADDED_FIELD_MAX)).max(MCP_ADDED_ARGS_MAX),
  env: EnvVars,
})

export const McpAddedHttp = z.strictObject({
  name: McpAddedName,
  type: z.literal('http'),
  url: z.string().trim().refine(isWebAddress, 'a web address starting with http:// or https://'),
  headers: HeaderVars,
  oauth: McpAddedOauth.optional(),
})

export const McpAddedServer = z.discriminatedUnion('type', [McpAddedStdio, McpAddedHttp])
export type McpAddedServerT = z.infer<typeof McpAddedServer>

/**
 * The stored file (`mcp-added.json`). Read leniently: one bad entry is dropped (and counted), never the whole list, and a newer
 * file's unknown keys are ignored. The writer always writes the strict shape.
 */
export const McpAddedFile = z.object({ v: z.literal(1), servers: z.array(z.unknown()).max(MCP_ADDED_MAX * 4) })

export function parseMcpAddedFile(value: unknown): { servers: McpAddedServerT[]; dropped: number } {
  const f = McpAddedFile.safeParse(value)
  if (!f.success) return { servers: [], dropped: 0 }
  const seen = new Set<string>()
  const servers: McpAddedServerT[] = []
  let dropped = 0
  for (const raw of f.data.servers) {
    // an entry a newer writer made may carry keys this reader does not know: keep the ones it does
    const p = McpAddedServer.safeParse(stripUnknown(raw))
    if (p.success && !seen.has(p.data.name) && servers.length < MCP_ADDED_MAX) {
      seen.add(p.data.name)
      servers.push(p.data)
    } else dropped++
  }
  return { servers, dropped }
}

const KNOWN = new Set(['name', 'type', 'command', 'args', 'env', 'url', 'headers', 'oauth'])
function stripUnknown(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  return Object.fromEntries(Object.entries(raw).filter(([k]) => KNOWN.has(k)))
}

/** What the sheet derives a name from: the host of an address, or the last word of a command that is not a flag. */
export function suggestMcpAddedName(input: string): string {
  const text = input.trim()
  let base = ''
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text)
      const host = url.hostname
      const labels = host.split('.')
      if (host.startsWith('[')) {
        // an IPv6 address has no site name: "ip6-" and what is inside the brackets, then the port
        base = `ip6-${host.slice(1, -1).replace(/^:+/, '').replace(/:+/g, '-')}${url.port ? `-${url.port}` : ''}`
      } else if (/^\d+(\.\d+){3}$/.test(host)) {
        // an IPv4 address has no site name either: all four parts, then the port (127.0.0.1:8765 is "127-0-0-1-8765")
        base = `${host}${url.port ? `-${url.port}` : ''}`
      } else {
        // the name of the site is the label before the top-level one (mcp.linear.app is "linear")
        base = labels.length >= 2 ? (labels[labels.length - 2] ?? '') : (labels[0] ?? '')
        // a name that is only digits ("a.1.2" gives "1") is no name: use the whole host
        if (/^\d+$/.test(base)) base = host
      }
    } catch {
      base = ''
    }
  } else {
    const words = text.split(/\s+/).filter((w) => w && !w.startsWith('-'))
    const word = [...words].reverse().find((w) => !/^(npx|uvx|node|bun|python3?|docker|run|exec)$/.test(w)) ?? ''
    base = (word.split('/').pop() ?? '').replace(/^(@|mcp-server-|server-)/, '').replace(/\.(js|ts|py|mjs)$/, '')
  }
  const name = base
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 64)
  return McpAddedName.safeParse(name).success ? name : ''
}

/** Plain words the Mac says, in one place. */
export const MCP_ADDED_WORDING = {
  notReady: 'Your Mac is not ready to add tools.',
  invalid: 'That tool is not complete. Check its name and its web address or command.',
  taken: 'A tool with that name is already added.',
  full: `You can add up to ${MCP_ADDED_MAX} tools.`,
  gone: 'That tool is not in the list any more.',
  saveFailed: "Your Mac couldn't save the list of tools.",
  unreadable: "Your Mac couldn't read the list of tools it had saved.",
  importFailed: "Your Mac couldn't read your Claude setup.",
  importGone: 'That tool is not in your Claude setup any more.',
  importNoClient:
    'Nothing was added: your Claude setup has no sign-in client id for this tool, so a client secret cannot be used. Show your Claude tools again, then add it.',
  importValues: 'Type the values Claude had written for this tool, then add it.',
  secretHeaders: 'Talos cannot give Claude a client secret for a tool that also has headers. Take one of them out.',
  secretAddress:
    'Talos cannot give Claude a client secret for this tool: its web address may hold a key (a sign-in part, a ?, a #, a $ or a long code). Use the plain address.',
} as const

/** A run of letters and digits long enough to be a key, or a UUID. */
const KEY_LIKE =
  /(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{16,}|[0-9]{16,}|[A-Za-z0-9]{32,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-/i

/**
 * Why a client secret cannot be used with this tool, in plain words; undefined when it can. Claude keeps a client secret under the tool's
 * name, address and headers, and its own command for saving one takes the address as an argument, which other programs can see for a
 * moment. So an address that may hold a key is refused, and so is a tool with headers (Claude looks those up under another key).
 */
export function clientSecretBlock(s: { url: string; headers: Record<string, string> }): string | undefined {
  if (Object.keys(s.headers).length > 0) return MCP_ADDED_WORDING.secretHeaders
  let u: URL
  let path: string
  try {
    u = new URL(s.url)
    path = decodeURIComponent(u.pathname)
  } catch {
    return MCP_ADDED_WORDING.secretAddress
  }
  const plain =
    /^https?:$/.test(u.protocol) &&
    !/[?#$@\\]/.test(s.url) &&
    !u.username &&
    !u.password &&
    !KEY_LIKE.test(path) &&
    redact(s.url) === s.url
  return plain ? undefined : MCP_ADDED_WORDING.secretAddress
}

export const McpAddedRequestFrame = ownerFrame('mcp_added.request', {
  request_id: Ulid,
  /** `list`: what is added. `add`: `server`. `remove`: `name`. `candidates`: what Claude's own setup has (read only). `import`: add the tool of that `name` from Claude's setup (the Mac reads it again itself). */
  op: z.enum(['list', 'add', 'remove', 'candidates', 'import']),
  server: McpAddedServer.optional(),
  name: z.string().max(200).optional(),
  /** With `import`: the values the owner typed again, by the name of the header or environment variable. Nothing else of the tool travels. */
  values: varsOf(HEADER_NAME).optional(),
  /** With `import`: the sign-in client secret the owner typed, for a tool whose candidate has `has_client_id`. Never read from Claude's setup. */
  client_secret: VarValue.optional(),
})

/** One added tool as an answer shows it: never a secret, only whether it holds one. */
export const McpAddedRow = z.object({
  name: z.string().max(200),
  type: z.enum(['stdio', 'http']),
  /** The web address or the command line (its first word), cut short. */
  target: z.string().max(300),
  has_secrets: z.boolean(),
})
export type McpAddedRowT = z.infer<typeof McpAddedRow>

/**
 * A server Claude's own setup already has, as an answer shows it: its name, its kind and where it points (an address without its query
 * or sign-in part, or a command's first word), never its arguments or values. Importing one sends back the NAME: the Mac reads Claude's
 * setup again and copies the tool itself. A written secret is not copied: `values_to_enter` names each header or environment variable
 * whose value the owner types again (a `${VAR}` reference is kept as it was).
 */
export const McpAddedCandidate = z.object({
  name: z.string().max(200),
  type: z.enum(['stdio', 'http']),
  target: z.string().max(300),
  /** A folder when the server applies to one project only (the owner's own words: a path he chose), else absent. */
  project: z.string().max(500).optional(),
  values_to_enter: z.array(z.string().max(200)).max(MCP_ADDED_VARS_MAX * 2),
  /** Claude signs in to it with a client id set up ahead of time, which comes along. It may also need a client secret, which does not: the owner types it. */
  has_client_id: z.boolean().optional(),
  /** Already in the Talos list. */
  added: z.boolean(),
})
export type McpAddedCandidateT = z.infer<typeof McpAddedCandidate>

export const McpAddedResultFrame = frame('mcp_added.result', {
  request_id: Ulid,
  ok: z.boolean(),
  servers: z.array(McpAddedRow).max(MCP_ADDED_MAX),
  candidates: z.array(McpAddedCandidate).max(MCP_ADDED_CANDIDATES_MAX).optional(),
  /** With `candidates`: how many of Claude's servers Talos cannot add (another kind, or a name or address it does not take). */
  left_out: z.number().int().min(0).max(10_000).optional(),
  /** Plain words for the owner when `ok` is false. */
  error: z.string().max(300).optional(),
})
