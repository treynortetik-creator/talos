// The shell guard for the computer's secret store (#1812 R1-1). The bridge keeps Slack bot tokens in the macOS Keychain or the Secret
// Service, and the permission deny rules for reading them are PREFIX rules: `/usr/bin/security ...`, `security -q ...` or `bash -c '...'`
// pass them. This looks at the program word after the wrappers, inside `sh -c`, `eval` and `$(...)`, the way gatedIn does for the
// terminal-only commands, and refuses the commands that read the store. It is a pattern guard that raises the cost for a session acting
// through Claude Code's tools, not a wall: a name built at run time passes it (docs/SECURITY.md says so).
import { basename } from 'node:path'
import { simpleCommands, WRAPPERS } from './shell-words.ts'
import { plainText } from './terminal-words.ts'

export const KEYCHAIN_DENY = ['Bash(security find-generic-password:*)', 'Bash(security dump-keychain:*)'] as const
export const SECRET_TOOL_DENY = ['Bash(secret-tool lookup:*)', 'Bash(secret-tool search:*)'] as const
/** In the deny list every session gets (guards/rules.ts denyRules): Main, threads and workers, not only MCP-app agent folders. */
export const SECRET_STORE_DENY = [...KEYCHAIN_DENY, ...SECRET_TOOL_DENY] as const

export const SECRET_STORE_REFUSAL =
  'Talos guard: this reads the computer’s secret store, where Talos keeps tokens. A session may not; the owner does that.'

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
/** `security` verbs that hand out a stored secret or the whole store. `-i` before the verb reads the verbs from stdin, so that is refused too. */
const SECURITY_READS = new Set([
  'find-generic-password',
  'find-internet-password',
  'find-key',
  'dump-keychain',
  'export',
])
const SECRET_TOOL_READS = new Set(['lookup', 'search'])
const D_BUS_CLIENTS = new Set(['gdbus', 'busctl', 'dbus-send', 'qdbus', 'dbus-monitor'])
const D_BUS_SECRETS = /org\.freedesktop\.secrets|org\.freedesktop\.Secret\.(?:Service|Item|Collection)/i
/** The text of a read, for a shell that is fed it through a pipe or a here-string. */
const READ_TEXT =
  /\b(?:security\s+(?:\S+\s+)*?(?:find-generic-password|find-internet-password|find-key|dump-keychain|export)|secret-tool\s+(?:\S+\s+)*?(?:lookup|search))\b/
/** A shell that reads its commands from stdin: `| sh`, `| bash -s`, `bash <<<`, `bash <(...)`. A `-c` shell is judged by its own string. */
const STDIN_SHELL = /(?:\||<<<|<\()\s*(?:\S*\/)?(?:sh|bash|zsh|dash|ksh)\b(?!\s+-\w*c\b)/

const program = (w: string): string => basename(w.replace(/^[({]+/, ''))
const justHelp = (rest: string[]) => rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h')

/**
 * Looks at every word of a simple command, not only the first: whatever comes before the program (a reserved word, a brace, a `!`,
 * a wrapper with options that take a value, `find -exec`, `xargs`) cannot hide it. A word whose basename is `security` or
 * `secret-tool` with a read verb anywhere after it is a read; `xargs` running either is refused whatever the verb (the verb comes
 * from the pipe). `--help` or `-h` alone after the verb reads nothing.
 */
function readsStore(cmd: string, depth: number): boolean {
  if (depth > 4) return false
  const text = cmd.replace(/\\\n/g, '') // a backslash-newline is no space: `sec\<nl>urity` is `security`
  if (STDIN_SHELL.test(plainText(text)) && READ_TEXT.test(plainText(text))) return true
  const inner = [...text.matchAll(/\$\(([^)]*)\)|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? '')
  if (inner.some((sub) => readsStore(sub, depth + 1))) return true
  for (const words of simpleCommands(text)) {
    for (let k = 0; k < words.length; k++) {
      const base = program(words[k] as string)
      const rest = words.slice(k + 1)
      if (base === 'security') {
        const verb = rest.findIndex((w) => SECURITY_READS.has(w))
        if (verb >= 0 && !justHelp(rest.slice(verb + 1))) return true
        const first = rest.findIndex((w) => !w.startsWith('-'))
        if (rest.slice(0, first < 0 ? undefined : first).includes('-i')) return true
        if (words.slice(0, k).some((w) => program(w) === 'xargs')) return true
      } else if (base === 'secret-tool') {
        const verb = rest.findIndex((w) => SECRET_TOOL_READS.has(w))
        if (verb >= 0 && !justHelp(rest.slice(verb + 1))) return true
        if (words.slice(0, k).some((w) => program(w) === 'xargs')) return true
      } else if (D_BUS_CLIENTS.has(base) && rest.some((w) => D_BUS_SECRETS.test(w))) return true
      else if (SHELLS.has(base)) {
        const c = words.findIndex((w, j) => j > k && /^-\w*c\w*$/.test(w))
        if (c > 0 && words[c + 1] !== undefined && readsStore(words[c + 1] as string, depth + 1)) return true
      } else if (base === 'eval' && readsStore(rest.join(' '), depth + 1)) return true
    }
  }
  return false
}

/** The refusal sentence when the command reads the secret store, else undefined. */
export function secretStoreRefusal(cmd: string): string | undefined {
  return readsStore(cmd, 0) ? SECRET_STORE_REFUSAL : undefined
}
