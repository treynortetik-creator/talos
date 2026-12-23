// The fake Mac's list of added tools for the app's own development and tests: held in memory, with the same refusals as the real Mac
// (a name already there, an offline Mac). It keeps the secrets it was given the way the Mac does and answers with rows only.
import { MCP_ADDED_WORDING, type McpAddedRowT, type McpAddedServerT } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { McpAddedAnswer, McpAddedClient } from './v2Client.ts'

const rowOf = (s: McpAddedServerT): McpAddedRowT => ({
  name: s.name,
  type: s.type,
  target: s.type === 'stdio' ? (s.command.split(/\s+/)[0] ?? '') : (s.url.split(/[?#]/)[0] ?? ''),
  has_secrets:
    Object.values(s.type === 'stdio' ? s.env : s.headers).some((v) => v.length > 0 && !/^\$\{[^}]*\}$/.test(v)) ||
    (s.type === 'http' && !!s.oauth?.client_secret),
})

/** What the fake Mac's Claude setup holds: one tool with a reference, one with a written value left blank for the owner, one with a sign-in client id. The address has a key in it that never reaches an answer. */
const CLAUDE_SETUP: { name: string; url: string; headers: Record<string, string>; clientId?: string }[] = [
  {
    name: 'example-linked',
    url: 'https://tools.example.test/linked',
    headers: { Authorization: 'Bearer ${EXAMPLE_TOKEN}' },
  },
  {
    name: 'example-written',
    url: 'https://tools.example.test/written?api_key=example-not-real',
    headers: { Authorization: '' },
  },
  {
    name: 'example-client',
    url: 'https://tools.example.test/client',
    headers: {},
    clientId: 'example-client-id',
  },
]

export function createFakeMcpAdded(d: { macOnline: () => boolean }): McpAddedClient & { held: McpAddedServerT[] } {
  const held: McpAddedServerT[] = []
  const answer = (extra: Partial<McpAddedAnswer> = {}): McpAddedAnswer => ({ servers: held.map(rowOf), ...extra })
  const online = () => {
    if (!d.macOnline()) throw new TalosClientError('mac_offline', 'Your Mac is away.')
  }
  return {
    held,
    async list() {
      online()
      return answer()
    },
    async candidates() {
      online()
      return answer({
        candidates: CLAUDE_SETUP.map((c) => ({
          name: c.name,
          type: 'http' as const,
          target: new URL(c.url).origin, // the Mac shows the scheme and host only
          values_to_enter: Object.entries(c.headers)
            .filter(([, v]) => v === '')
            .map(([k]) => k),
          ...(c.clientId ? { has_client_id: true } : {}),
          added: held.some((s) => s.name === c.name),
        })),
        leftOut: 0,
      })
    },
    async importTool(name, values, clientSecret) {
      online()
      const c = CLAUDE_SETUP.find((x) => x.name === name)
      if (!c) return answer({ error: MCP_ADDED_WORDING.importGone })
      if (held.some((s) => s.name === name)) return answer({ error: MCP_ADDED_WORDING.taken })
      const headers = Object.fromEntries(
        Object.entries(c.headers).map(([k, v]) => [k, v === '' ? (values?.[k] ?? '') : v]),
      )
      if (Object.values(headers).some((v) => v === '')) return answer({ error: MCP_ADDED_WORDING.importValues })
      if (clientSecret && !c.clientId) return answer({ error: MCP_ADDED_WORDING.importNoClient })
      const oauth = c.clientId
        ? { oauth: { client_id: c.clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) } }
        : {}
      held.push({ name, type: 'http', url: c.url, headers, ...oauth })
      return answer()
    },
    async add(server) {
      online()
      if (held.some((s) => s.name === server.name)) return answer({ error: MCP_ADDED_WORDING.taken })
      held.push(server)
      return answer()
    },
    async remove(name) {
      online()
      const at = held.findIndex((s) => s.name === name)
      if (at < 0) return answer({ error: MCP_ADDED_WORDING.gone })
      held.splice(at, 1)
      return answer()
    },
  }
}
