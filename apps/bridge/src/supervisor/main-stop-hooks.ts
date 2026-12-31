// Claude Code runs no Stop hook when a turn of Main is ended at its last reply (main-last-reply.ts). Here the bridge looks for itself whether
// one of them would have had something to do; then the turn goes on, and the hook runs as ever. Any doubt counts as something to do.
//   channel-debt.py   the bridge keeps that debt itself (reply-debt-turn.ts)
//   hands-free.py     something to do while hands-free is on, or a record of its last turn is left
//   mod-fallback.py   something to do while a background task runs; with none left, `writeNoTasks` writes the empty list it would have written
//   any other         the person's own, or another add-on's, which nobody here can stand in for
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { smallText, writeFileAtomic } from '../fsutil.ts'
import { gazetteerPath } from '../memory/reflex.ts'
import { MANAGED_SETTINGS, SDK_SETTINGS_MAX_BYTES, userSettingsPath } from '../sdk-thread/checks.ts'
import { isSessionId } from './session-id.ts'

type Env = Record<string, string | undefined>
type Settings = {
  hooks?: { Stop?: Array<{ hooks?: Array<{ command?: unknown }> }> }
  enabledPlugins?: Record<string, unknown>
} | null

const OURS = /\/hooks\/(channel-debt|hands-free|mod-fallback)\.py"/
const HANDS_FREE = ['hands-free.json', 'hands-free-debt.json', 'hands-free-turn.json']

function handsFree(agentDir: string, env: Env): boolean {
  const folders = [agentDir, realpathSync(agentDir)].map((dir) => dirname(gazetteerPath(dir, env)))
  return folders.some((dir) => HANDS_FREE.some((name) => existsSync(join(dir, name))))
}

/** Do these settings bring a Stop hook, or an add-on that may, which is not Talos's own? */
function foreign(text: string | null): boolean {
  if (!text?.trim()) return false
  const set = JSON.parse(text) as Settings
  const stop = (set?.hooks?.Stop ?? []).flatMap((group) => group.hooks ?? [])
  const plugins = Object.entries(set?.enabledPlugins ?? {})
  return (
    stop.some((h) => typeof h.command !== 'string' || !OURS.test(h.command)) ||
    plugins.some(([name, on]) => on !== false && !name.endsWith('@talos-local'))
  )
}

export function stopHookHasWork(o: {
  agentDir: string
  env: Env
  given?: string | undefined
  tasks: boolean
}): boolean {
  if (o.tasks) return true
  const folder = ['settings.json', 'settings.local.json'].map((name) => join(o.agentDir, '.claude', name))
  const files = [userSettingsPath(o.env), ...folder, ...MANAGED_SETTINGS]
  const inline = o.given?.trimStart().startsWith('{')
  if (o.given && !inline) files.push(o.given)
  try {
    for (const dir of MANAGED_SETTINGS.map((path) => join(dirname(path), 'managed-settings.d')))
      if (existsSync(dir)) files.push(...readdirSync(dir).map((name) => join(dir, name)))
    if (handsFree(o.agentDir, o.env) || (inline && foreign(o.given ?? null))) return true
    return files.some(
      (path) => path !== null && existsSync(path) && foreign(smallText(path, SDK_SETTINGS_MAX_BYTES) ?? '?'),
    )
  } catch {
    return true
  }
}

/** What mod-fallback.py writes at the end of a turn that leaves nothing running. False: it could not be written, so the hook must run. */
export function writeNoTasks(home: string, sessionId: string | null | undefined, at: number): boolean {
  if (!sessionId || !isSessionId(sessionId)) return false
  try {
    const body = { v: 1, at, session_id: sessionId, background_tasks: [] }
    writeFileAtomic(join(home, 'state', 'agents-stop', `${sessionId}.json`), JSON.stringify(body))
    return true
  } catch {
    return false
  }
}
