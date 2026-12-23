// The Read and Grep tools do not open a saved key (#2464, protocol secret-card.ts). A key is used from a shell, `NAME="$(cat '<path>')" cmd`,
// which this guard never touches: there is no `Read(...)` deny rule for `keys/` and the folder is not in HOME_NEVER, because Claude Code
// applies those rules to `cat` in a shell and in the sandbox too, which would block the one way a key is meant to be used. So the tools
// are refused here, by name, and the refusal repeats the usage line. This only slows an agent down: its shell can read the file (docs/SECURITY.md).
// `keys` is in HOME_READ_ONLY (a shell write is refused by touchesReadOnly, on the real write targets) but NOT in the whole-command text rule
// (rules.ts READ_ONLY_STRICT): that rule would refuse the usage line itself whenever it sits beside an interpreter, a redirect or a pipe.
import { isAbsolute, join, resolve as resolvePath, sep } from 'node:path'
import { spellings } from './path-spellings.ts'
import type { GuardCall, GuardConfig, GuardDeny } from './rules.ts'

export const KEYS_READ_REFUSAL =
  'Talos guard: a saved key is not opened with the Read or Grep tool. To use it, run the command like this: NAME="$(cat \'<the key file>\')" your-command. Never print it and never write it into another file.'

const under = (p: string, target: string) => p === target || p.startsWith(target + sep)

/** `resolve` follows links to where a path really is (rules.ts `real`); passed in so this file does not import its caller's code at load. */
export function keysReadDecision(
  call: GuardCall,
  cfg: GuardConfig,
  resolve: (p: string) => string,
): GuardDeny | undefined {
  if (call.tool_name !== 'Read' && call.tool_name !== 'Grep') return undefined
  const input = (call.tool_input ?? {}) as Record<string, unknown>
  const named = call.tool_name === 'Read' ? input.file_path : input.path
  const start = typeof named === 'string' && named ? named : call.tool_name === 'Grep' ? call.cwd : undefined
  if (typeof start !== 'string') return undefined
  const spelled = start.startsWith('~') ? join(cfg.userHome, start.slice(1)) : start
  // a relative path is the folder the tool runs in, joined to the path it was given
  const full = isAbsolute(spelled) ? spelled : resolvePath(call.cwd ?? cfg.userHome, spelled)
  const abs = resolve(full).toLowerCase()
  const keys = spellings(join(cfg.home, 'keys'))
  const inside = keys.some((k) => under(abs, k))
  // A search from above reaches keys/ below it: refused from ~/.config and ~/.config/talos and every folder between. A search of the
  // home folder itself or of anything above it is NOT refused (it would stop every ordinary search of a work folder that lives there);
  // docs/SECURITY.md says so. A folder that does not hold keys/ is never refused by this.
  const above = call.tool_name === 'Grep' && keys.some((k) => under(k, abs))
  const userHomeOrAbove = spellings(cfg.userHome).some((u) => under(u, abs))
  return inside || (above && !userHomeOrAbove) ? { deny: KEYS_READ_REFUSAL } : undefined
}
