// Ported from t3code apps/web/src/components/settings/mcpServerForm.logic.ts, commit 9abb7287 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// The "Add a tool" sheet's draft and its checks, with no screen in them: what the owner typed becomes one tool or the first thing
// that stops it. The rules themselves (a name, a web address, a variable name) are the protocol's own (packages/protocol/src/mcp-added.ts),
// so the sheet and the Mac agree.
import {
  clientSecretBlock,
  hasControlChar,
  isEnvName,
  isHeaderName,
  isWebAddress,
  MCP_ADDED_ARGS_MAX,
  MCP_ADDED_FIELD_MAX,
  MCP_ADDED_VARS_MAX,
  type McpAddedCandidateT,
  McpAddedName,
  McpAddedServer,
  type McpAddedServerT,
  suggestMcpAddedName,
} from '@talos-app/protocol'
import { ADD_TOOL_TEXT } from './add-tool-text.ts'

/** A header (a web address tool) or an environment variable (a command tool) being edited. */
export type VarDraft = {
  id: number
  name: string
  value: string
  /** Claude's own setup had a value here that was left behind: the owner types it again before this can be added. */
  mustEnter: boolean
}

export type Draft = {
  name: string
  /** The name was typed by hand: it is no longer derived from the address or the command. */
  nameEdited: boolean
  address: string
  command: string
  vars: VarDraft[]
  clientId: string
  clientSecret: string
}

let nextId = 0
export const newVar = (): VarDraft => ({ id: nextId++, name: '', value: '', mustEnter: false })
export const emptyDraft = (): Draft => ({
  name: '',
  nameEdited: false,
  address: '',
  command: '',
  vars: [],
  clientId: '',
  clientSecret: '',
})

/** The values still to type before a tool of Claude's own setup can be added (each name the Mac said is left behind). */
export const missingValues = (c: McpAddedCandidateT, typed: Readonly<Record<string, string>>): string[] =>
  c.values_to_enter.filter((n) => !typed[n])

/** Why a client secret typed for a tool of Claude's setup cannot be sent, in plain words. An empty one is fine: not every client has one. */
export const clientSecretProblem = (secret: string): string | undefined =>
  hasControlChar(secret)
    ? ADD_TOOL_TEXT.clientSecretChars
    : secret.length > MCP_ADDED_FIELD_MAX
      ? ADD_TOOL_TEXT.clientSecretLong
      : undefined

/** One word per space, with "…" or '…' keeping spaces inside a word. Null when a quote is never closed. */
export function splitCommand(text: string): string[] | null {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let has = false
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      has = true
    } else if (/\s/.test(ch)) {
      if (cur || has) out.push(cur)
      cur = ''
      has = false
    } else cur += ch
  }
  if (quote) return null
  if (cur || has) out.push(cur)
  return out
}

/** The reverse of splitCommand, for showing a command Claude's setup already has. */
export const joinCommand = (words: readonly string[]): string =>
  words.map((w) => (w === '' || /[\s"']/.test(w) ? `"${w.replace(/"/g, "'")}"` : w)).join(' ')

/** The name a draft would get on its own: from its web address, else from its command. */
export const derivedName = (d: Pick<Draft, 'address' | 'command'>): string =>
  suggestMcpAddedName(d.address.trim() || d.command)

/** What changing a field does to the name: it follows the address or command until the name is typed by hand. */
export function withField(d: Draft, patch: Partial<Draft>): Draft {
  const next = { ...d, ...patch }
  return next.nameEdited ? next : { ...next, name: derivedName(next) }
}

export type Problem =
  | { field: 'name'; reason: 'invalid' | 'taken' }
  | { field: 'target'; reason: 'missing' | 'both' }
  | { field: 'address'; reason: 'invalid' }
  | { field: 'command'; reason: 'invalid' | 'long' }
  | { field: 'variable'; id: number; reason: 'name' | 'duplicate' | 'value' | 'many' | 'chars' }
  | { field: 'clientId'; reason: 'missing' }
  | { field: 'clientSecret'; reason: 'unusable'; text: string }

/** The first thing stopping an add, if any. `taken` holds the names already in the list. */
export function draftProblem(d: Draft, taken: ReadonlySet<string>): Problem | undefined {
  const name = d.name.trim()
  if (!McpAddedName.safeParse(name).success) return { field: 'name', reason: 'invalid' }
  if (taken.has(name)) return { field: 'name', reason: 'taken' }
  const address = d.address.trim()
  const command = d.command.trim()
  if (!address && !command) return { field: 'target', reason: 'missing' }
  if (address && command) return { field: 'target', reason: 'both' }
  if (address) {
    if (!isWebAddress(address)) return { field: 'address', reason: 'invalid' }
  } else {
    const words = splitCommand(command)
    if (!words || words.length === 0 || !words[0]) return { field: 'command', reason: 'invalid' }
    if (words.length - 1 > MCP_ADDED_ARGS_MAX) return { field: 'command', reason: 'long' }
  }
  if (d.vars.length > MCP_ADDED_VARS_MAX) return { field: 'variable', id: d.vars[0]?.id ?? 0, reason: 'many' }
  const seen = new Set<string>()
  for (const v of d.vars) {
    const vn = v.name.trim()
    if (!(address ? isHeaderName(vn) : isEnvName(vn))) return { field: 'variable', id: v.id, reason: 'name' }
    // header names are not case-sensitive; environment names are
    const key = address ? vn.toLowerCase() : vn
    if (seen.has(key)) return { field: 'variable', id: v.id, reason: 'duplicate' }
    seen.add(key)
    if (hasControlChar(v.value)) return { field: 'variable', id: v.id, reason: 'chars' }
    if (v.mustEnter && v.value.length === 0) return { field: 'variable', id: v.id, reason: 'value' }
  }
  if (address && d.clientSecret && !d.clientId.trim()) return { field: 'clientId', reason: 'missing' }
  if (address && d.clientSecret) {
    const headers = Object.fromEntries(d.vars.map((v) => [v.name.trim(), v.value]))
    const text = clientSecretProblem(d.clientSecret) ?? clientSecretBlock({ url: address, headers })
    if (text) return { field: 'clientSecret', reason: 'unusable', text }
  }
  return undefined
}

/** Plain words for a problem. */
export function problemText(p: Problem): string {
  switch (p.field) {
    case 'name':
      return p.reason === 'taken'
        ? 'A tool with that name is already added.'
        : 'Use letters, digits, - and _ for the name (up to 64). Talos keeps a few names for itself.'
    case 'target':
      return p.reason === 'both'
        ? 'Fill in a web address or a command, not both.'
        : 'Fill in a web address or a command.'
    case 'address':
      return 'A web address starts with https:// (or http://) and has no spaces.'
    case 'command':
      return p.reason === 'long'
        ? 'That command has too many parts.'
        : 'That command is empty or a quote is not closed.'
    case 'variable':
      return p.reason === 'name'
        ? 'That name is not allowed: a header name has no spaces or : ( ) , / ; =, and an environment name is letters, digits and _ and does not start with a digit.'
        : p.reason === 'chars'
          ? 'A value here has a line break or another character that cannot be sent.'
          : p.reason === 'duplicate'
            ? 'Two rows have the same name.'
            : p.reason === 'many'
              ? 'That is too many rows.'
              : 'Type this value again. It was not copied from Claude.'
    case 'clientId':
      return 'A sign-in secret needs its client id.'
    case 'clientSecret':
      return p.text
  }
}

/** The tool a valid draft makes; null when the schema itself still refuses it (the checks above come first, so this is the last guard). */
export function serverOf(d: Draft): McpAddedServerT | null {
  const name = d.name.trim()
  const vars = Object.fromEntries(d.vars.map((v) => [v.name.trim(), v.value]))
  const address = d.address.trim()
  const raw = address
    ? {
        name,
        type: 'http',
        url: address,
        headers: vars,
        ...(d.clientId.trim()
          ? { oauth: { client_id: d.clientId.trim(), ...(d.clientSecret ? { client_secret: d.clientSecret } : {}) } }
          : {}),
      }
    : (() => {
        const [command = '', ...args] = splitCommand(d.command.trim()) ?? []
        return { name, type: 'stdio', command, args, env: vars }
      })()
  const ok = McpAddedServer.safeParse(raw)
  return ok.success ? ok.data : null
}
