// Why a thread did not start (`start_failed`), in words for the person: the app shows them, and so does the line about a message that waits.
// The Mac app says the same from its own copy (apps/desktop/Sources/TalosDesktopCore/StartWhy.swift): change both.
// `again` (messageStartsAgain): the owner's next message starts it too, not only Restart. Either way what waits goes out with it.
import { homedir } from 'node:os'
import { clipUnits, redact, type WorkerEntryT } from '@talos-app/protocol'
import { goneFolder } from '../sdk-thread/folder-gone.ts'
import { plainPath } from '../worker/project-settings.ts'

/**
 * A failed start that the owner's next message tries again, once: an SDK thread's, for any reason but a missing folder (folder-gone.ts has
 * its own rule). Never a crash loop, nor a thread the owner stopped. A pane's supervisor takes no message for a failed thread: only Restart.
 */
export const messageStartsAgain = (e: WorkerEntryT | undefined): boolean =>
  e?.runtime === 'sdk' &&
  e.state === 'failed' &&
  e.error?.code === 'start_failed' &&
  e.stopped_why !== 'owner' &&
  goneFolder(e) === null

/** The setting names a refusal lists, when each is a plain name (project-settings.ts `shown`, WorkerHook.shownKey). */
const settingNames = (detail: string): string[] | null => {
  const m = / sets (.{1,140}?) (?:in env, which|for the session, which)/s.exec(detail)
  const names = m?.[1]?.split(', ') ?? []
  return m ? names.filter((n) => /^[A-Za-z0-9_]{1,64}$/.test(n)) : null
}

/** `detail` is the refusal as the supervisor wrote it: nothing of it is repeated here but a setting's plain name. */
export function startWhy(detail: string | undefined, again = false): string {
  const d = detail ?? ''
  const then = again ? 'then write again or press Restart.' : 'then press Restart.'
  const retry = again ? 'Write again or press Restart to try again.' : 'Press Restart to try again.'
  const names = settingNames(d)
  if (names !== null) {
    if (names.length === 0)
      return `A setting in your agent's folder isn't allowed in threads. Ask your agent to remove it from its settings, ${then}`
    return names.length === 1
      ? `A setting in your agent's folder isn't allowed in threads: ${names[0]}. Ask your agent to remove it from its settings, ${then}`
      : `Settings in your agent's folder aren't allowed in threads: ${names.join(', ')}. Ask your agent to remove them from its settings, ${then}`
  }
  if (/settings(?:\.local)?\.json (?:cannot be read|is not |has an env that)/.test(d))
    return `The settings in your agent's folder can't be read. Ask your agent to repair them, ${then}`
  if (/^the (?:thread )?folder .* (?:does not exist$|cannot be resolved)/s.test(d))
    return `Its folder isn't there. Put it back (or connect its drive), ${then}`
  if (d.startsWith('no claude program')) return `Talos can't find Claude Code on your Mac. Install it, ${then}`
  if (d === 'nobody is signed in')
    return `You're not signed in to the agent that answers here. Sign in in Settings, Other agents, ${then}`
  if (/did not finish starting in time|no verified hello|never connected to Talos/.test(d))
    return `It took too long to start. ${retry}`
  if (/ended while it was starting|exited (?:while starting|during its start)/.test(d))
    return `It stopped while it was starting. ${retry}`
  return `${retry} If it happens again, show your agent the details.`
}

/** The refusal itself, for behind Details: on one line, without keys, the home folder as `~`. */
export const startDetail = (detail: string, userHome = homedir()): string =>
  clipUnits(redact(plainPath(detail.replace(/\s+/g, ' ').trim()), { userHome }), 300)
