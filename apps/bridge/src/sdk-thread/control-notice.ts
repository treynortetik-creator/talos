// Carries out an SDK thread's control wake (park, resume, restart, fresh) and answers it with ONE line in the thread, judged from what
// the runner did. A start that did not come up at once is told in the past tense and with no promise: nothing here watches it, so a
// hold that runs out, a Stop or a bridge restart cannot make the line false. A park or restart that waits for the running turn says so
// (the runner tells it if that restart then does not come up). A control that changed nothing is audited only (`wake_no_effect`).
import {
  WAKE_REASON_TEXT,
  WAKE_WHAT,
  type WakeControlActionT,
  type WakeFileT,
  wakeDoneNotice,
} from '@talos-app/protocol'
import { quietWake, type WakeNotices } from '../worker-lifecycle/index.ts'
import { APP_AWAY, SEAL_HELD, WAITING } from './host-gate.ts'
import type { SdkThreadRunner } from './runner.ts'
import { HOLD, type NotifyResult } from './runner-util.ts'

type ControlWake = WakeFileT & { action: WakeControlActionT }

/** The restart that waited for a turn's end (runner.ts `finishPark`): only a session control asks for one. */
export const RESTART = { action: 'restart', reason: 'control' } as const

/** What stopped a start, in the owner's words, by how the runner's own words begin. Fixed text: a reason's details (a path, a key) stay in the audit. */
const WHY: ReadonlyArray<[begins: string, said: string]> = [
  [HOLD.cap, 'every session slot was in use'],
  [HOLD.pane, 'its terminal session had not ended yet'],
  [HOLD.login, 'Talos had not read the login environment yet'],
  [HOLD.child, 'its earlier session was still running'],
  [HOLD.handoff, 'the saved sessions file could not be written'],
  [HOLD.registry, 'the saved sessions file could not be read'],
  [HOLD.turn, 'its session was busy'],
  [APP_AWAY, 'the Talos app was not open. Open it'],
  [SEAL_HELD, 'the Talos app’s safety check had not passed. Open the app to see why'],
  [WAITING, 'the Talos app had not prepared this folder’s sandbox yet'],
]
const whyOf = (why: string | null): string =>
  WHY.find(([begins]) => why?.startsWith(begins))?.[1] ?? 'the session could not start'

/**
 * The line for a control whose start did not come up at once (held or failed), or null for any other result; a fresh start always has
 * one. `why`: what held it (`waitOf`). In the past tense: a line the relay refused is posted again minutes later.
 */
export function notStartedLine(
  wake: Pick<ControlWake, 'action' | 'reason'>,
  result: NotifyResult,
  why: string | null,
): string | null {
  const reason = WAKE_REASON_TEXT[wake.reason]
  if (result === 'kept')
    return `Talos did not ${WAKE_WHAT.fresh} (${reason}): ${whyOf(why)}. The old conversation is kept. Ask again to try once more.`
  const said = result === 'held' ? whyOf(why) : result === 'failed' ? 'the session did not start' : null
  const next = 'If it has not started since, send a message to try again.'
  // the conversation is set aside before the start is tried (`setAside`), so this is so whatever the start comes to
  if (wake.action === 'fresh') {
    const aside = `Talos set this thread's old conversation aside (${reason}); its transcript is kept on this computer. New messages go to a fresh conversation.`
    return said ? `${aside} Its session could not start right away: ${said}. ${next}` : aside
  }
  return said && `Talos could not ${WAKE_WHAT[wake.action]} right away (${reason}): ${said}. ${next}`
}

export async function carryOutControl(
  runner: SdkThreadRunner,
  notices: WakeNotices,
  audit: (event: string, fields?: Record<string, string>) => void,
  wake: ControlWake,
): Promise<void> {
  const id = wake.thread_id
  const say = (text: string) => notices.say(id, wake.action, text, quietWake(wake))
  const done = (busy = false) => say(wakeDoneNotice(wake, { busy }) as string)
  const noEffect = () => audit('wake_no_effect', { thread: id, action: wake.action, state: runner.stateOf(id) })
  const parks = (w: ReturnType<SdkThreadRunner['waitOf']>['parkAfterTurn']) => w === 'owner' || w === 'cap'
  const state = runner.stateOf(id)
  const pending = runner.waitOf(id).parkAfterTurn
  if (wake.action === 'park') {
    await runner.park(id, wake.reason === 'governor' ? 'cap' : 'owner')
    if ((state === 'idle' || state === 'stopping') && pending !== 'restart' && runner.stateOf(id) === 'parked')
      return done()
    // it waits for the turn: said by the park that began the wait, not by one that joins it (the governor's comes every 30 s)
    if (parks(runner.waitOf(id).parkAfterTurn) && !parks(pending))
      return say(`Talos will ${WAKE_WHAT.park} after its current turn (${WAKE_REASON_TEXT[wake.reason]}).`)
    return noEffect()
  }
  const asked = wake.reason === 'control' // the owner or Main asked for it: a crash loop does not hold it back
  const result =
    wake.action === 'resume'
      ? await runner.notify(id, asked ? 'asked' : 'resume')
      : await runner.requestRestart(id, wake.action === 'fresh', asked)
  if (state === 'running' && runner.waitOf(id).parkAfterTurn === 'restart')
    return pending === 'restart' ? noEffect() : done(true)
  if (result === 'started') return done()
  const line = notStartedLine(wake, result, runner.waitOf(id).holdWhy)
  return line ? say(line) : noEffect()
}
