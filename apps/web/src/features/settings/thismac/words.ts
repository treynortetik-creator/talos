// The page's own words for what the Mac app says in codes. One plain sentence each.
import type { MAC_QUIT_SHORTCUTS, MacSettingKey, MacSettingNote } from '@talos-app/protocol'
import type { MacFailure } from './store.ts'

export const MAC_NOTE_WORDS: Record<MacSettingNote, string> = {
  login_needs_approval: 'Approve Talos in System Settings → General → Login Items so it can open when you log in.',
  on_battery: 'Your Mac is on battery, so it may go to sleep.',
  awake_refused: 'Your Mac did not allow this. It may go to sleep.',
  character_snoozed: 'Snoozed for now.',
  character_art_problem: "The character can't be shown because its pictures can't be loaded.",
  character_replies_held:
    'A microphone has been on for a very long time, so new replies wait. Close the app that uses it.',
  character_mic_unknown: "Talos can't tell if you are in a meeting, so replies are shown anyway.",
  after_reopen: "Saved. It takes effect when you open Talos again; until then your agent can't start.",
}

type QuitShortcut = (typeof MAC_QUIT_SHORTCUTS)[number]
export const QUIT_LABEL: Record<QuitShortcut, string> = { hold: 'Hold', twice: 'Press twice', once: 'At once' }
/** The line under "Quit with ⌘Q": what it does now. */
export const QUIT_WORDS: Record<QuitShortcut, string> = {
  hold: 'Hold it for about a second and let go, or press it twice quickly. One press only shows a reminder.',
  twice: 'Press it twice quickly. One press only shows a reminder, however long you hold it.',
  once: 'One press quits Talos.',
}

/** Why a row is not available, in the words of the Mac's own window (MacSettingsText, KeepWorking): the code alone does not say it. */
const NOT_AVAILABLE_WORDS: Partial<Record<MacSettingKey, string>> = {
  keep_working: 'Your agent stops when you quit Talos: this Mac is missing a helper that keeps it going.',
  open_terminal_on_dialog: 'Used when your agent runs in a window.',
  unstick_main: 'Used when your agent runs in a window.',
  own_check: 'The extra lock, or a stricter check set up on this Mac, needs this on.',
}
export const macLockWords = (key: MacSettingKey, lock: MacFailure): string =>
  (lock === 'not_available' && NOT_AVAILABLE_WORDS[key]) || MAC_REASON_WORDS[lock]

/** A refused or unanswered change, and (for the lock codes) why a row is locked. */
export const MAC_REASON_WORDS: Record<MacFailure, string> = {
  needs_click:
    'Your Mac needs your own click or key for this. With VoiceOver, use Settings in a Separate Window in the Talos menu.',
  locked_while_running: 'Stop your agent to change this.',
  locked_while_threads_run: 'Stop your thread agents to change this.',
  locked_while_agent_and_threads_run: 'Stop your agent and your thread agents to change this.',
  always_on: 'Your agent keeps working when you quit Talos. To stop it too, use Quit Talos and stop my agent in Setup.',
  unknown_thread: 'That thread is gone. Choose another thread.',
  could_not_save: 'Your Mac couldn’t save that setting. Try again in a moment.',
  not_available: 'This control isn’t available here. Check Settings on your Mac.',
  no_answer: 'Your Mac didn’t answer. Check the setting before trying again.',
}

/** In the picture of a bug report, where this Mac's settings stand. */
export const LEFT_OUT_WORDS = "Your Mac's settings are left out of this picture."
