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
  // an unreadable saved mode stops the next start too (restoredMainMode), so that line says to check it, not what happens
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

export function restoredMainMode(
  home: string,
  session: string,
  configured: () => string,
  tell: MainDeps['tell'],
): LiveMode | undefined {
  const raw = readSmallFile(file(home), 4096)
  if (raw.kind === 'absent') return
  if (raw.kind !== 'data') throw Error('Main’s saved permission mode could not be read.')
  const state = JSON.parse(raw.text)
  if (state.session !== session) return
  const mode = state.mode as LiveMode
  if (!Object.hasOwn(mainModeLabels, mode)) throw Error('Main’s saved permission mode is invalid.')
  const initial = configured()
  if (modeOf([], mode).rank <= modeOf([], initial).rank) return mode
  unlinkSync(file(home))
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
