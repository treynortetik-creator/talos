// Optional Mac recovery. Only a failed resume can earn one fresh start. A missing file could
// mean a different config folder, and a timeout or process exit says nothing about the file.
import type { MainLaunchConfig } from '@talos-app/protocol'
import { SdkOptionsRefused } from '../sdk-thread/options.ts'
import { ClaudeResumeMissingError, classifyClaudeStartError } from '../sdk-thread/start-errors.ts'
import { keepMainReset } from '../wake-me/limit-reset.ts'
import type { MainDeps } from './main-deps.ts'
import { followMainMode } from './main-permission-state.ts'
import { startRefusalLine } from './main-sdk-refusal.ts'
import { isSessionId } from './session-id.ts'

// Supervisor.StopReason.startFailedOtherwise. The Mac shows the same advice on My agent now.
export const START_AGAIN =
  "Your agent couldn’t start. Try again. If it keeps happening, the reason is in Settings → This Mac → Setup: Mac app's log."

// Match a diagnosis about the conversation itself, never just a parse error (it might be a settings file).
const badFile =
  /\b(?:corrupt(?:ed)?|damaged|malformed|invalid) (?:session |conversation )?(?:transcript|session file|conversation file)\b/i
const unusable =
  /\b(?:transcript|session|conversation)(?: file)? (?:is |was )?(?:corrupt(?:ed)?|damaged|malformed|too (?:long|large))\b/i
const tooLong =
  /\b(?:prompt_too_long|prompt (?:is )?too long|context window (?:is )?(?:full|exceeded)|context_length_exceeded)\b/i

export function startFailure(error: unknown, stage: string, stderr: string, recovery: boolean) {
  const init = stage === 'SDK initialization'
  const known = init ? classifyClaudeStartError(error, stderr) : undefined
  const missing = known instanceof ClaudeResumeMissingError
  const note = known?.message ?? startRefusalLine(error, stage)
  const refused = error instanceof SdkOptionsRefused || (known?.retry === false && !(recovery && missing))
  const diagnostic = `${error instanceof Error ? error.message : ''}\n${stderr}`
  const broken =
    recovery && init && (missing || badFile.test(diagnostic) || unusable.test(diagnostic) || tooLong.test(diagnostic))
  const retry = !refused && (init || (recovery && stage !== 'Claude sign-in'))
  return { missing, note, broken, retry }
}

export type FreshStart = { from: string; id: string; agentDir: string; configDir: string | undefined }

/** After the last failed child is gone. An empty or unreadable-as-a-conversation file is the same
 * case MainSupervisor.sessionTrouble mends. No transcript is ever moved, edited or removed. */
export function freshStart(d: MainDeps, cfg: MainLaunchConfig, env: Record<string, string>, missing: boolean) {
  const from = cfg.session.id
  if (!from || !d.sessionSaved(cfg.agentDir, from, env)) return
  if (missing && !d.conversationEmpty(cfg.agentDir, from, env)) return
  const id = d.newSessionId()
  if (!isSessionId(id) || id === from || d.sessionSaved(cfg.agentDir, id, env)) return
  return { from, id, agentDir: cfg.agentDir, configDir: env.CLAUDE_CONFIG_DIR }
}

export function stillWanted(d: MainDeps, fresh: FreshStart, cfg = d.config()) {
  const login = d.macSdk?.loginEnv()
  return (
    !('error' in cfg) &&
    cfg.runtime === 'sdk' &&
    cfg.autoRestart &&
    cfg.agentDir === fresh.agentDir &&
    cfg.session.id === fresh.from &&
    d.macSdk?.recovery?.() &&
    !!login &&
    (login.CLAUDE_CONFIG_DIR || undefined) === fresh.configDir
  )
}

/** Commit only after initialization and sign-in, before any turn. The ordinary new-session
 * SessionStart hook supplies memory/HANDOFF.md as data. Never submit it as an owner message. */
export function adoptFresh(d: MainDeps, home: string, fresh: FreshStart) {
  if (!stillWanted(d, fresh)) throw new Error('The conversation changed while starting.')
  d.saveSessionId(fresh.id)
  const saved = d.config()
  if ('error' in saved || saved.session.id !== fresh.id) throw new Error('The conversation could not be saved.')
  followMainMode(home, fresh.from, fresh.id, d)
  keepMainReset(home, undefined)
  d.audit('main_sdk_fresh_session', { from: fresh.from, to: fresh.id })
}
