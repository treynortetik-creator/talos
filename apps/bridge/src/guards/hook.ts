// `talos-app guard-hook --config <guards.json> --sha <hex>`: the PreToolUse hook that `install-guards` registers. It fails
// closed: anything it cannot read or decide is answered with a deny. The rules file is checked against the hash that was
// written into the hook command at install time, so editing or emptying guards.json blocks every call instead of loosening it.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { ownDecision } from './own-rules.ts'
import { type GuardConfig, guardDecision } from './rules.ts'

const answer = (reason: string, permissionDecision: 'deny' | 'ask' = 'deny') =>
  JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: reason },
  })

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

/** The rules, only if the file is byte for byte what install wrote and has every field. Throws otherwise. */
export function loadGuardConfig(path: string, sha: string | undefined): GuardConfig {
  return parseGuardConfig(readFileSync(path), sha)
}

/** `loadGuardConfig` on bytes already read (the refresh reads them through a no-follow open). Throws the same way. */
export function parseGuardConfig(raw: Buffer, sha: string | undefined): GuardConfig {
  if (!sha || createHash('sha256').update(raw).digest('hex') !== sha)
    throw new Error('guards.json does not match install')
  const c = JSON.parse(raw.toString('utf8')) as GuardConfig
  const ok =
    ['home', 'checkout', 'claudeHome', 'userHome'].every(
      (k) => typeof (c as Record<string, unknown>)[k] === 'string',
    ) &&
    strings(c.protectedPaths) &&
    strings(c.writeDenied) &&
    c.writeDenied.length > 0
  if (!ok) throw new Error('guards.json is incomplete')
  return c
}

/** The smaller check (own-rules.ts): refuses what it finds, and a rules file that was changed; a schedule change asks the person. */
async function ownHook(path: string, sha: string | undefined): Promise<void> {
  let cfg: GuardConfig
  try {
    cfg = loadGuardConfig(path, sha)
  } catch {
    process.stdout.write(
      `${answer("Talos: the rules that protect Talos's own settings were changed, so this is not run. A restart of the agent writes them anew.")}\n`,
    )
    return
  }
  const call = JSON.parse(await Bun.stdin.text()) as { tool_name?: unknown; tool_input?: unknown; cwd?: unknown }
  if (typeof call.tool_name !== 'string') return
  const cwd = typeof call.cwd === 'string' ? { cwd: call.cwd } : {}
  const d = ownDecision({ tool_name: call.tool_name, tool_input: call.tool_input, ...cwd }, cfg)
  if (!d) return
  const said =
    'deny' in d ? answer(d.deny) : 'ask' in d ? answer(d.ask, 'ask') : JSON.stringify({ systemMessage: d.say })
  process.stdout.write(`${said}\n`)
}

export async function mainGuardHook(args: string[]): Promise<number> {
  const at = args.indexOf('--config')
  const sat = args.indexOf('--sha')
  if (args.includes('--own')) {
    await ownHook(args[at + 1] as string, sat < 0 ? undefined : args[sat + 1])
    return 0
  }
  try {
    const cfg = loadGuardConfig(args[at + 1] as string, sat < 0 ? undefined : args[sat + 1])
    const call = JSON.parse(await Bun.stdin.text()) as { tool_name?: unknown; tool_input?: unknown; cwd?: unknown }
    if (typeof call.tool_name !== 'string') throw new Error('no tool_name')
    const cwd = typeof call.cwd === 'string' ? call.cwd : undefined
    const d = guardDecision({ tool_name: call.tool_name, tool_input: call.tool_input, ...(cwd ? { cwd } : {}) }, cfg)
    if (d) process.stdout.write(`${answer(d.deny)}\n`)
  } catch {
    process.stdout.write(
      `${answer('Talos guard could not read this call or its rules, or the rules changed since this session started (a new release refreshes them at the next start of Main), so it is blocked. A restart of this session picks up the current rules; if it is still blocked after one, tell the owner (they run `talos-app install-guards` again).')}\n`,
    )
  }
  return 0
}
