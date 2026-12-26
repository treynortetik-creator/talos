// Every word the read-only terminal view shows, in one place (docs/CHANGELOG.md, "Watch your agent's terminal"). The card is fixed
// app UI: nothing an agent writes can make, fill in or point at it, and one tap opens one view.
import type { TermCloseWhy } from '@talos-app/protocol'

export const TERM_WORDS = {
  cardTitle: "Watch your agent's terminal",
  // This piece has no indicator on the Mac, so it claims none (the Mac app's "remote viewer open" window is a later piece).
  cardLine: 'Read-only. Nothing you do here types into it.',
  pickerLabel: 'Which terminal',
  watch: 'Watch',
  watchAgain: 'Watch again',
  opening: 'Opening…',
  close: 'Close',
  footer: "You're watching. Nothing you do here types into the terminal.",
  terminalLabel: 'Terminal output, read-only',
  catchingUp: 'Catching up',
  watching: 'Watching',
  needsUpdate: 'Update Talos on your Mac to watch its terminal.',
  relayNeedsUpdate: 'This relay needs an update before it can show the terminal.',
  macAway: "Your Mac isn't connected. You can watch its terminal when it is.",
  unpinned: 'Waiting for your Mac to confirm this device.',
  loadFailed: "The terminal couldn't load. Try again.",
  // piece 2: typing (docs/PROTOCOL.md, "Typing"). The cards are fixed app UI, like the watch card.
  typeCardTitle: "Type into your agent's terminal",
  typeCardLine: "Your keys go to the agent's session.",
  open: 'Open',
  typeFooterWatch: "You're watching.",
  switchToTyping: 'Switch to typing',
  watchOnly: 'Watch only',
  terminalLabelTyping: 'Terminal output. Click it to type.',
  keysLabel: 'Terminal keys',
  typeButton: 'Type',
  typeInputLabel: 'Type into the terminal',
  hideKeyboard: 'Hide keyboard',
  moreKeys: 'More keys',
  moreLabel: 'More terminal keys',
  ctrlNext: 'ctrl: next key',
  ctrlLocked: 'ctrl locked: tap ctrl to let go',
  paste: 'Paste',
  pasteRefused: "Paste isn't allowed here. Use the keyboard's own paste.",
  pasteEmpty: 'Nothing to paste.',
  keyHome: 'home',
  keyEnd: 'end',
  keyPageUp: 'pg ↑',
  keyPageDown: 'pg ↓',
  hideTyping: 'Hide typing',
  showTyping: 'Show typing',
  hideTypingOn: 'Typing is hidden',
  tooLong: "That's more than 4 KiB. Send it in smaller pieces.",
  tooFast: 'Typing too fast for the connection. Slow down a little.',
  stalled: 'Your Mac stopped answering, so the terminal closed.',
  outOfStep: 'Your keys and your Mac got out of step, so the terminal closed.',
  notSentLabel: 'Not sent',
  ctrl: 'Ctrl',
  esc: 'Esc',
  tab: 'Tab',
  enter: 'Enter',
  ctrlC: '^C',
  // piece 3: a shell on the Mac (docs/PROTOCOL.md, "The shell"). The card is fixed app UI, like the other two.
  shellCardTitle: 'Open a shell on your Mac',
  shellCardLine: 'Runs as you; sudo asks for your password. Your Mac shows it is open; closes after 10 min idle.',
  openShell: 'Open shell',
  shellTitle: 'Shell on your Mac',
  terminalLabelShell: 'Shell on your Mac. Click it to type.',
  shellMacAway: "Your Mac isn't connected. You can use a shell when it is.",
  shellStalled: 'Your Mac stopped answering, so the shell closed.',
  shellOutOfStep: 'Your keys and your Mac got out of step, so the shell closed.',
} as const

/** `Typing from this phone · 4 min`, and the web's. */
export const typingLine = (device: 'phone' | 'browser', left: string): string => `Typing from this ${device} · ${left}`

/** `60 min left`: under a shell's title, which already says what it is. */
export const shellLine = (left: string): string => (left === 'closing' ? left : `${left} left`)

/** The hint under the terminal, with the pane's name in it. */
export const withName = (text: string, name: string): string => text.replace('{name}', name)

/** What never left the page, as a count of keys (never what they were): the owner types them again. Null when nothing was lost. */
export function notSentWords(keys: number): string | null {
  if (keys <= 0) return null
  return `Not sent: ${keys} key${keys === 1 ? '' : 's'}. Type ${keys === 1 ? 'it' : 'them'} again.`
}

/** What was sent and not acked: it may be in the pane already. Null when there is none. */
export function maybeWords(keys: number): string | null {
  return keys > 0 ? 'May have reached the pane: check before typing it again.' : null
}

/** `<name>'s terminal`: the header. */
export const terminalTitle = (name: string): string => `${name}'s terminal`

/** The time left, as the header says it. */
export function timeLeft(secondsLeft: number): string {
  if (secondsLeft <= 0) return 'closing'
  if (secondsLeft < 60) return 'under 1 min'
  return `${Math.ceil(secondsLeft / 60)} min`
}

/** What a shell ending says where it differs from a view (the same word, a different thing that ended). */
const ENDED_SHELL: Record<string, string> = {
  no_mac_app: 'Open the Talos Mac app to use a shell.',
  closed_at_mac: 'Closed on your Mac.',
  refused: "Your Mac didn't accept this shell. Try again.",
  open_timeout: "Your Mac didn't answer in time. Try again.",
  idle: 'The shell closed after 10 minutes without typing.',
  max: 'The shell closed after an hour, the longest one stays open.',
  too_many: 'A shell is already open. Close it first.',
  socket_closed: 'The connection dropped, so the shell closed.',
  restart: 'Talos restarted on your Mac, so the shell closed.',
  input_failed: "Your Mac couldn't take your keys, so the shell closed.",
  pane_gone: 'The shell ended.',
  no_pane: "The shell couldn't start on your Mac. Try again.",
  mac_offline: 'Your Mac went away, so the shell closed.',
  revoked: 'This device was removed, so the shell closed.',
  keyframe: 'The shell kept needing a fresh picture, so it closed.',
  unsupported: 'Update Talos on your Mac to use a shell.',
}

const ENDED: Record<string, string> = {
  no_mac_app: ENDED_SHELL.no_mac_app as string,
  closed_at_mac: ENDED_SHELL.closed_at_mac as string,
  idle: 'The terminal closed after 10 minutes with nobody looking at it.',
  max: 'The terminal closed after an hour, the longest one stays open.',
  pane_gone: "The agent's terminal ended.",
  no_pane: 'That agent has no terminal running right now.',
  switching:
    'That agent is finishing what it is doing. Its terminal opens as soon as it is done: tap Open terminal again in a moment.',
  resized: 'The terminal was resized on your Mac, so it closed.',
  socket_closed: 'The connection dropped, so the terminal closed.',
  mac_offline: 'Your Mac went away, so the terminal closed.',
  restart: "Your Mac's Talos restarted, so the terminal closed.",
  revoked: 'This device was removed, so the terminal closed.',
  keyframe: 'The terminal kept needing a fresh picture, so it closed.',
  too_many: 'Four terminals are already open. Close one first.',
  unsupported: TERM_WORDS.needsUpdate,
  refused: "Your Mac didn't accept that. Check this device's clock and try again.",
  input_failed:
    "Your Mac couldn't type into the terminal, so it closed. If it was showing a tmux menu, close that on the Mac and open this again.",
}

/** The play button on a command, from a phone or a browser (runOnMac.ts). */
export const RUN_WORDS = {
  label: 'Run on your Mac',
  waiting: 'Getting your shell ready, then your command runs.',
  busy: "Your command wasn't run: the shell didn't get ready for it. You can type here instead.",
  cut: "Your command didn't arrive whole, so it wasn't run. Tap play again.",
  maybe: 'Your command may have run. Check before you tap play again.',
  notRun: "Your command wasn't run.",
  back: 'Back to the chat',
  old: 'This command is more than a week old. Ask your agent for a new one.',
  unpinned: 'Your Mac has to approve this device first. Then tap play again.',
  relayNeedsUpdate: 'Your Talos server needs an update before it can run this.',
  macAway: "Your Mac isn't connected. Wake it, then tap play again.",
  needsUpdate: 'Update Talos on your Mac, then tap play again.',
} as const

const RUN_REFUSED: Record<string, string> = {
  no_mac_app: 'Open the Talos app on your Mac, then tap play again.',
  too_many: 'A shell is already open. Close it, then tap play again.',
  rate_limited: 'A shell is already open. Close it, then tap play again.',
  mac_offline: RUN_WORDS.macAway,
  device_not_pinned: RUN_WORDS.unpinned,
  unsupported: RUN_WORDS.needsUpdate,
}

/** Why the shell of a play button is gone, and what became of the command. `said` is what the terminal itself says. */
export function runEndedWords(
  phase: 'waiting' | 'sending' | 'ran' | 'busy' | 'cut',
  why: string | null,
  said: string | null,
) {
  if (phase === 'cut') return RUN_WORDS.cut
  const shell = why === null ? said : endedWords(why, true)
  if (phase === 'waiting') return (why && RUN_REFUSED[why]) || [shell, RUN_WORDS.notRun].filter(Boolean).join(' ')
  if (phase === 'sending') return [shell, RUN_WORDS.maybe].filter(Boolean).join(' ')
  return said ?? shell
}

/** Why a view ended, in words. `closed` (the owner's own Close) has none: the card just comes back. */
export function endedWords(why: TermCloseWhy | string, shell = false): string | null {
  if (why === 'closed') return null
  if (shell) return ENDED_SHELL[why] ?? ENDED[why] ?? 'The shell closed.'
  return ENDED[why] ?? 'The terminal closed.'
}
