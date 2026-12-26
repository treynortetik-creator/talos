import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { mainClaudeDir } from '../claude-dir.ts'
import { writeJsonAtomic } from '../fsutil.ts'
import { readSmallFile } from '../small-file.ts'
import type { MainDeps } from './main-deps.ts'
import { mainMode } from './main-mode.ts'
import { mainSettings, modeOf, settingSources, withPermissionMode } from './worker-policy.ts'

export type LiveMode = 'default' | 'auto' | 'bypassPermissions'
export const mainModeLabels = { default: 'Ask me', auto: 'Auto', bypassPermissions: 'Bypass all' }
const file = (home: string) => join(home, 'sdk-host-requests', '.main-permission-state')

export function rememberMainMode(home: string, session: string, mode: LiveMode) {
  writeJsonAtomic(file(home), { session, mode }, 0o600, { durable: true })
}

/**
 * The CLI moved Main to another session id (/clear, /resume): the owner's saved mode follows it.
 * No saved mode says nothing. A saved mode that cannot be read or parsed, or a failed save, is audited and told:
 * the next start would read the old session's mode, not match it, and bring Main back in its usual setting without a word.
 */
export function followMainMode(
  home: string,
  from: string,
  to: string,
  say: { tell?: MainDeps['tell']; audit: MainDeps['audit'] },
  write: typeof writeJsonAtomic = writeJsonAtomic,
  read: typeof readSmallFile = readSmallFile,
) {
  const failed = (after: string) => {
    say.audit('main_mode_follow_failed')
    say.tell?.({
      kind: 'sdk_line',
      text: `Main could not keep its permission setting for the new conversation. ${after}`,
    })
  }
  // the next start may read it again, or find it damaged and ask (restoredMainMode), so that line says to check it, not what happens
  const unread = () => failed('Check its permission setting after the next restart.')
  let state: { session?: unknown }
  try {
    const raw = read(file(home), 4096)
    if (raw.kind === 'absent') return
    if (raw.kind !== 'data') return unread()
    state = JSON.parse(raw.text)
  } catch {
    return unread()
  }
  if (state?.session !== from) return
  try {
    write(file(home), { ...state, session: to }, 0o600, { durable: true })
  } catch {
    failed('After a restart it will use its usual setting.')
  }
}

const DAMAGED_LINE =
  'Main could not read its saved permission setting, so it now uses Ask me. You can change it again at any time.'

/**
 * The mode the owner set in the chat, for a start of the same conversation. One that is damaged never stops the start and never
 * widens it: Main asks (or keeps its usual setting where that is narrower still), and the owner is told.
 */
export function restoredMainMode(
  home: string,
  session: string,
  configured: () => string,
  tell: MainDeps['tell'],
): LiveMode | undefined {
  const raw = readSmallFile(file(home), 4096)
  if (raw.kind === 'absent') return
  let state: { session?: unknown; mode?: unknown } | null = null
  try {
    if (raw.kind === 'data') state = JSON.parse(raw.text)
  } catch {}
  // whose mode it was can be read, and it is another conversation's
  if (typeof state?.session === 'string' && state.session !== session) return
  const damaged =
    state?.session !== session || typeof state.mode !== 'string' || !Object.hasOwn(mainModeLabels, state.mode)
  const mode = damaged ? 'default' : (state?.mode as LiveMode)
  const initial = configured()
  if (modeOf([], mode).rank <= modeOf([], initial).rank) {
    if (damaged) {
      // saved again whole, so the line comes once; a save that fails only means it is said at the next start too
      try {
        rememberMainMode(home, session, mode)
      } catch {}
      tell?.({ kind: 'sdk_line', text: DAMAGED_LINE })
    }
    return mode
  }
  try {
    unlinkSync(file(home))
  } catch (e) {
    if (!damaged) throw e
  }
  tell?.({
    kind: 'sdk_line',
    text: `Main went back to ${mainModeLabels[initial as LiveMode] ?? initial} after it restarted.`,
  })
}

export function restoredPaneArgs(
  home: string,
  session: string,
  args: string[],
  agentDir: string,
  env: Record<string, string>,
  tell: MainDeps['tell'],
) {
  const mode = restoredMainMode(
    home,
    session,
    () => {
      const own = mainSettings(args, agentDir, env)
      const configured = mainMode(
        { agentDir, talosHome: home, claudeDir: mainClaudeDir(env, env.HOME ?? home) },
        own,
        [],
        settingSources(args, env),
      )
      return modeOf(args, configured).name ?? 'default'
    },
    tell,
  )
  return mode ? withPermissionMode(args, mode) : args
}
