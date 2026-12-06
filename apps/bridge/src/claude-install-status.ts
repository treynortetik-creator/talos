// The status file of `talos-app claude install` (run/claude-install.json) and how it is read back. Kept apart from the installer
// so readiness.ts and the health beat read it without loading the installer, and the installer loads readiness without a cycle.
//
// The file is trusted state that goes to the phone, so it holds no sentence: only a reason CODE (and an exit number), mapped to Talos's
// own sentence when it is read. Anything else in the file (a forged reason, a link) never reaches the beat or `ready --json`.
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const INSTALL_PHASES = ['checking', 'installing', 'verifying', 'done', 'failed'] as const
export type InstallPhase = (typeof INSTALL_PHASES)[number]
/** What the owner reads. Built from a code on every read, never stored. */
export type InstallStatus = { phase: InstallPhase; reason: string | null; at: string }
export type ClaudeFacts = { found: boolean; version: string | null; tooOld: boolean | null }

const REASON_SENTENCES = {
  running: 'Another Claude install is already running.',
  already: 'Claude is already installed.',
  timeout: 'The install took too long and was stopped.',
  start: 'Talos could not start the installer.',
  nocurl: 'The installer needs /usr/bin/curl, and this computer has none.',
  exit: 'The installer stopped with an error. Its log is in the Talos logs folder.',
  missing: "The installer finished but this computer can't find Claude.",
  noversion: "The installer finished but this computer can't tell which version of Claude it left.",
  old: 'The installer finished but the Claude it left is too old.',
  interrupted: 'The install was interrupted.',
  gone: 'The install stopped before it finished.',
} as const
export type ReasonCode = keyof typeof REASON_SENTENCES
export const isReasonCode = (v: unknown): v is ReasonCode => typeof v === 'string' && Object.hasOwn(REASON_SENTENCES, v)
/** The sentence for a code, with the installer's exit number when there is one. */
export const reasonSentence = (code: ReasonCode, exit?: number | null): string =>
  code === 'exit' && Number.isInteger(exit) && (exit as number) >= 0 && (exit as number) <= 255
    ? `The installer stopped with an error (exit ${exit}). Its log is in the Talos logs folder.`
    : REASON_SENTENCES[code]
const GENERIC_FAILED = 'The install did not finish.'

/** A status older than this is not shown (and a lock older than this is not trusted to a pid that may have been reused). */
export const INSTALL_STALE_MS = 30 * 60_000

export const claudeInstallStatusFile = (home: string) => join(home, 'run', 'claude-install.json')
export const lockFile = (home: string) => join(home, 'run', 'claude-install.lock')

/** The process is certainly gone (ESRCH). Alive, not ours to signal (EPERM) or not a pid: false. */
export const pidIsGone = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH'
  }
}
/** Some process of that group is still there. */
const groupAlive = (group: number): boolean => {
  if (!Number.isInteger(group) || group <= 1) return false
  try {
    process.kill(-group, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
/** A small regular file's text (never through a link, a folder or a pipe), or undefined. */
export const readRegular = (f: string, maxBytes = 4096): string | undefined => {
  try {
    const st = lstatSync(f)
    if (!st.isFile() || st.size > maxBytes) return undefined
    return readFileSync(f, 'utf8').trim()
  } catch {
    return undefined
  }
}
/** The lock's words: the install process, and the installer's process group once it has started. */
export const lockWords = (text: string): { pid: number; group: number | null } => {
  const [a, b] = text.split(/\s+/)
  return { pid: Number(a), group: b === undefined ? null : Number(b) }
}

/**
 * True while the lock is a regular file that names a live install (its process, or the installer's group). A lock that is not a regular
 * file, has a modification time in the future (a clock that stepped back, or a planted one), or is older than 30 minutes is stale.
 */
export function lockHeld(home: string, nowMs: number = Date.now()): boolean {
  const f = lockFile(home)
  let mtime: number
  try {
    const st = lstatSync(f)
    if (!st.isFile()) return false
    mtime = st.mtimeMs
  } catch {
    return false
  }
  const age = nowMs - mtime
  if (age < -2_000) return false
  const text = readRegular(f)
  if (text === undefined) return false
  const { pid, group } = lockWords(text)
  if (!Number.isInteger(pid) || pid <= 0) return age < 60_000 // being written, or junk: by its age
  if (age > INSTALL_STALE_MS) return false
  return !pidIsGone(pid) || (group !== null && groupAlive(group))
}

/** What is written: phase, a code and an exit number, never a sentence. */
export type StoredStatus = { phase: InstallPhase; code: ReasonCode | null; exit?: number; at: string }

/**
 * The status the app and the phone show, or null: no file, a file that is not ours, an unknown phase, or one older than 30 minutes.
 * The reason is Talos's sentence for the stored code; an unknown code reads as a generic sentence (failed) or nothing. A phase that says
 * the install is going while nothing holds the lock reads as failed: the installer is gone, so the phone never shows "Installing" forever.
 */
export function readInstallStatus(home: string, nowMs: number = Date.now()): InstallStatus | null {
  const text = readRegular(claudeInstallStatusFile(home))
  if (text === undefined) return null
  try {
    const j = JSON.parse(text) as { phase?: unknown; code?: unknown; exit?: unknown; at?: unknown }
    if (!INSTALL_PHASES.includes(j.phase as InstallPhase) || typeof j.at !== 'string') return null
    const age = nowMs - Date.parse(j.at)
    if (!Number.isFinite(age) || age > INSTALL_STALE_MS || age < -2_000) return null
    const phase = j.phase as InstallPhase
    if ((phase === 'checking' || phase === 'installing' || phase === 'verifying') && !lockHeld(home, nowMs))
      return { phase: 'failed', reason: reasonSentence('gone'), at: j.at }
    const reason = isReasonCode(j.code)
      ? reasonSentence(j.code, typeof j.exit === 'number' ? j.exit : null)
      : phase === 'failed'
        ? GENERIC_FAILED
        : null
    return { phase, reason, at: j.at }
  } catch {
    return null
  }
}
