// "Start again" on the pairing page in the Mac app: the page asks the Mac app for a fresh one-use code for this window
// (`new_pair_code`); the Mac answers with `enroll_code`, which changes the address fragment (EnrollPage follows it).
import { SHELL_FEATURE_NEW_PAIR_CODE } from '@talos-app/protocol'
import { getShell } from './shell.ts'

/** True inside a Mac app that answers `new_pair_code` (an older Mac app does not list `new-pair-code` and would drop the message). */
export function canAskNewPairCode(): boolean {
  return getShell()?.features?.includes(SHELL_FEATURE_NEW_PAIR_CODE) === true
}

/** Asks the Mac app for a new code. False when there is no such shell or the message could not be posted. */
export function askNewPairCode(): boolean {
  const shell = getShell()
  return shell ? shell.bridge.send({ type: 'new_pair_code' }) : false
}
