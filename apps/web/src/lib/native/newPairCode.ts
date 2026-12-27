// "Start again" on the pairing page in the Mac app: the page asks the Mac app for a fresh one-use code for this window
// (`new_pair_code`); the Mac answers with `enroll_code`, which changes the address fragment (EnrollPage follows it).
import { SHELL_FEATURE_NEW_PAIR_CODE } from '@talos-app/protocol'
import { getShell } from './shell.ts'

/** True inside a Mac app that answers `new_pair_code` (an older Mac app does not list `new-pair-code` and would drop the message). */
export function canAskNewPairCode(): boolean {
  return getShell()?.features?.includes(SHELL_FEATURE_NEW_PAIR_CODE) === true
}

// The owner's press in this window, until the Mac app's answer to it is used. Only that one code goes on without Continue: a code
// that arrives unasked, or by the address alone, could be another Mac's, so it still waits for a press.
const ANSWER_WAIT_MS = 30_000
let askedAt: number | null = null
let answer: string | null = null

/** Asks the Mac app for a new code. False when there is no such shell or the message could not be posted. */
export function askNewPairCode(): boolean {
  const shell = getShell()
  const sent = shell ? shell.bridge.send({ type: 'new_pair_code' }) : false
  askedAt = sent ? Date.now() : null
  answer = null
  return sent
}

/** The Mac app sent a code (`enroll_code`). True when it answers a press in this window a moment ago. */
export function pairCodeArrived(code: string): boolean {
  answer = askedAt !== null && Date.now() - askedAt < ANSWER_WAIT_MS ? code : null
  askedAt = null
  return answer !== null
}

/** True once, for the code that answered the press. */
export function takeAskedCode(code: string): boolean {
  if (answer === null || answer !== code) return false
  answer = null
  return true
}
