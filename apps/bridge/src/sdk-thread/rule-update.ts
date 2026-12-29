import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { HookCallback, Options } from '@anthropic-ai/claude-agent-sdk'
import { AgentConfig } from '@talos-app/protocol'
import { loadEnv } from '../config.ts'
import { readJsonFile, writeFileAtomic } from '../fsutil.ts'
import { serverRules } from '../instructions.ts'
import { readSmallFile } from '../small-file.ts'
import { isSessionId } from '../supervisor/session-id.ts'

function pruneRules(dir: string) {
  if (!lstatSync(dir).isDirectory()) return
  const before = Date.now() - 90 * 24 * 3600_000
  for (const name of readdirSync(dir)) {
    if (!isSessionId(name)) continue
    try {
      const path = join(dir, name)
      const stat = lstatSync(path)
      if (stat.isFile() && stat.mtimeMs < before) unlinkSync(path)
    } catch {
      // Another session may have removed it.
    }
  }
}

// Only today's tool-server text can supply words. The saved comparison contains no paths or instructions.
export function ruleUpdate(
  home: string,
  resume: boolean,
  { text, cards }: ReturnType<typeof serverRules>,
): HookCallback {
  const sentences = text.split(/\n|(?<=[.!?]["”]?)\s+/).filter(Boolean)
  const hashes = sentences.map((s) => createHash('sha256').update(s).digest('hex'))
  const current = hashes.join('\n')
  let submitted = false
  return async (input) => {
    if (submitted || input.agent_id !== undefined || input.hook_event_name !== 'UserPromptSubmit') return {}
    if (!isSessionId(input.session_id) || input.source === 'poll_event' || /^\/compact(?:\s|$)/.test(input.prompt))
      return {}
    submitted = true
    const dir = join(home, 'session-rules')
    const file = join(dir, input.session_id)
    const saved = readSmallFile(file, 32 * 1024)
    if (saved.kind === 'data' && saved.text === current) return {}
    const old =
      saved.kind === 'data' && /^(?:[a-f0-9]{64}\n)*[a-f0-9]{64}$/.test(saved.text)
        ? new Set(saved.text.split('\n'))
        : null
    const removed = old && [...old].some((hash) => !hashes.includes(hash))
    const changes = old ? sentences.filter((s, i) => !old.has(hashes[i]!) && !(removed && cards.includes(s))) : []
    if (!old || removed) changes.push(cards)
    try {
      writeFileAtomic(file, current)
      pruneRules(dir)
    } catch {
      // An unwritable record can repeat the reminder on restart. Never hold up the turn.
    }
    if (!resume || !changes.length) return {}
    return {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: `From Talos (updated rules): ${changes.join(' ')}`,
      },
    }
  }
}

/** A warm start can end without a turn. Only a submitted prompt takes the update. */
export function watchRules(home: string, options: Options, thread?: string, agentDir?: unknown) {
  const config = AgentConfig.safeParse(readJsonFile(join(home, 'config.json')))
  if (!config.success) return
  const vars = {
    ...options.env,
    TALOS_APP_HOME: home,
    TALOS_APP_MAIN_RUNTIME: 'sdk',
    TALOS_APP_WORKER_THREAD: thread,
    TALOS_AGENT_DIR: typeof agentDir === 'string' ? agentDir : undefined,
  }
  const rules = serverRules(config.data, loadEnv(vars), vars)
  const hook = ruleUpdate(home, !!options.resume, rules)
  options.hooks = {
    ...options.hooks,
    UserPromptSubmit: [...(options.hooks?.UserPromptSubmit ?? []), { hooks: [hook] }],
  }
}
