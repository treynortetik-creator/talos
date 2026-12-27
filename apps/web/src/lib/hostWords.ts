// The app's words for the agent's computer, from the bridge's host feature (packages/protocol/src/host.ts). "Your
// computer" when the host is not known: an older bridge, or a device not pinned yet (it gets no presence features).
import { type Host, hostOf } from '@talos-app/protocol'
import { useTalos } from './client.ts'
import { macPlace } from './macPlace.ts'
import { getShell } from './native/shell.ts'

export type HostWords = {
  /** "your Mac", "your computer" */
  computer: string
  /** The agent's computer is not reachable. */
  offline: string
  /** The running session needs a restart for a change to take effect. */
  restart: string
  /** Where the owner puts back the last good setup: it is never done from the phone. Null where the host has no such action to name (a Mac has no menu item for it). */
  restore: string | null
  /** What runs the agent there: "the Mac app", "Talos". */
  app: string
  /**
   * Claude Code there is not signed in (presence.main is `signin`): what to do, in plain words. Null where the host sends
   * no such state (a Mac's supervisor publishes none yet), so the app shows no banner rather than a wrong one.
   */
  signin: string | null
}

export function hostWords(host: Host | null): HostWords {
  if (host === 'mac')
    return {
      computer: 'your Mac',
      app: 'the Mac app',
      offline: placeWords('Your Mac is offline.', host),
      restart: 'On your Mac, choose Restart my agent in the Talos menu bar.',
      signin: null,
      restore: null,
    }
  // any other host: an older bridge may still say 'windows' or 'linux'; those get the words for a computer not known yet
  return {
    computer: 'your computer',
    app: 'Talos',
    offline: 'Your computer is offline.',
    restart: 'On your computer, restart Talos, or quit Claude Code and start it again if you run it yourself.',
    signin:
      'Claude needs you to sign in: use the sign-in card in this app. If there is no card, sign in to Claude on your computer.',
    restore: 'To put back the last good setup, do it on your computer, not from here.',
  }
}

export function useHostWords(): HostWords {
  return hostWords(useHost())
}

// The last host this device heard, kept on the device: before sign-in (login, enroll) and while not connected there are no
// presence features, and a returning Mac owner should still read the Mac words there. Only 'mac' is kept.
const HOST_KEY = 'talos.host'
export function rememberHost(host: Host | null): void {
  if (!host) return
  try {
    if (host !== 'mac')
      localStorage.removeItem(HOST_KEY) // an older bridge on another computer: a Mac heard before is not this one
    else if (localStorage.getItem(HOST_KEY) !== host) localStorage.setItem(HOST_KEY, host)
  } catch {
    // storage blocked (private window): the words fall back to "your computer"
  }
}
export function rememberedHost(): Host | null {
  try {
    const h = localStorage.getItem(HOST_KEY)
    return h === 'mac' ? h : null
  } catch {
    return null
  }
}

/**
 * The agent's computer: from the bridge's live features, else the last one this device heard, else unknown. Only a Mac is
 * known: an older bridge may still say 'windows' or 'linux', and that reads as a computer not known yet.
 */
export function hostFrom(features: readonly string[] | undefined): Host | null {
  const live = hostOf(features)
  if (live) return live === 'mac' ? 'mac' : null
  return rememberedHost()
}
export function useHost(): Host | null {
  const heard = hostFrom(useTalos((s) => s.presence.features))
  // inside the Mac app's own window the computer is a Mac, even on a fresh install that has heard no features yet
  return getShell() !== null ? 'mac' : heard
}

/** For a fixed sentence about "Your Mac": the same text, except in the Mac app's own window (below). Ask when it is shown, not at load. */
export const macWords = (text: string): string => (getShell() === null ? text : ownMacWindowWords(text))

const ownMacWindowWords = (text: string) =>
  text
    .replace(/\b(?:[Yy]our Mac|The Mac|Your computer) is offline\b/g, "Talos on this Mac isn't connected")
    .replace(/\bYour Mac may be offline\b/g, 'Talos on this Mac may not be connected')
    .replace(/\byour Mac, which is offline\b/g, "this Mac, which isn't connected")
    .replace(/\bYour Mac isn't reachable\b/g, "Talos on this Mac isn't connected")
    .replace(/\bwait for your Mac to be reachable\b/g, 'wait until Talos on this Mac is connected')
    .replace(/^.+'s Mac is offline\b/, "Talos on this Mac isn't connected") // named after the agent, on a card
    .replace(/\bMac (?:is )?offline\b/g, 'Not connected')

/**
 * A Mac sentence for the host it is shown on. On a Mac it is the very same text, byte for byte. Elsewhere only the place
 * words change: "your Mac", "the Mac", "a Mac" → "your computer", "this Mac" → "this computer", "Mac online/offline" →
 * "Computer online/offline". "Mac app" is never touched (that is the viewer, not the agent's computer). A sentence that
 * names a Mac-only control or command does not go through here: it gets its own words per host (hostSteps).
 * The Mac app's own window is the one exception: the owner is sitting at that Mac, so it is never called offline there (#1875).
 */
export function placeWords(text: string, host: Host | null): string {
  if (host === 'mac') return macWords(text)
  return text
    .replace(/\b([Yy])our Mac\b(?! app)/g, '$1our computer')
    .replace(/'s Mac\b(?! app)/g, "'s computer") // "Talos's Mac is offline", whatever the name
    .replace(/\b([Tt])his Mac\b(?! app)/g, '$1his computer')
    .replace(/\bThe Mac\b(?! app)/g, 'Your computer')
    .replace(/\b(?:the|a) Mac\b(?! app)/g, 'your computer')
    .replace(/\bMac (online|offline)\b/g, 'Computer $1')
}

/**
 * Sentences that name a command or a control, in a Mac's words or, for a computer not known yet, in plain ones. A Mac's are
 * the app's sentences as they were, byte for byte.
 */
export type HostSteps = {
  /** The bridge's key was refused by the server: the owner's own step to get the key and send it to whoever runs the server. */
  keyDetail: string
  /** The same problem, first: who to ask. */
  keyFix: string
  /** A second bridge took over and both are gone: what to do. */
  superseded: string
  /** Offline long enough to be asleep or stopped: what to check. `days` is the relay's buffer, "7 days". */
  asleep: (days: string) => string
  /** The mod stopped reporting: what to check. */
  modQuiet: string
  /** Sign-in screen, a device whose key could not be proved: how to set it up again. */
  loginProof: string
  /** A thread session stopped at a question only the computer can show: where to answer it. */
  answerThere: string
  /** A thread session stopped for a reason this version does not know: where to look. */
  lookThere: string
  /** Another bridge took over with the same key, and the owner did not start one: what to do. */
  rotate: string
  /** A dialog card whose prompt can't be shown in the app: where to answer it. */
  dialogHere: string
  /** A dialog card nobody answered in time. */
  dialogExpired: string
}

/** Marks a command shown for a Mac: a step for the person who runs the server, until the app can do it. */
const ADVANCED_STEP = 'An Advanced step for whoever runs your server:'

/** The same mark on a step only the owner can do: whoever runs the server is not at the owner's computer. */
const OWNER_ADVANCED_STEP = 'An Advanced step:'
const SEND_KEY_LINE =
  'run talos-app doctor --key-details and send the BRIDGE_PUBKEY= line it prints to whoever runs your server.'

const MAC_STEPS: HostSteps = {
  keyFix: 'Tell the person who helps you with Talos.',
  keyDetail: `${OWNER_ADVANCED_STEP} on your Mac, ${SEND_KEY_LINE}`,
  superseded: `Talos on the older computer reconnects on its own within a minute or two. If it does not, this Mac’s key is probably in use elsewhere, so it needs a new one. ${ADVANCED_STEP} on this Mac, run talos-app rotate.`,
  asleep: (days) =>
    `Wake the Mac and open Talos on it: if your agent has stopped, choose Start Talos in the Talos menu bar. Your messages wait on the server for up to ${days}.`,
  modQuiet:
    "If it doesn't answer you: on your Mac, click the Talos icon at the top of the screen and choose Restart my agent. That stops what it is doing and starts it again.",
  loginProof: "This device couldn't prove its key. Open Talos on your Mac and connect this device again.",
  answerThere:
    'It stopped at a question only the Mac can answer. On your Mac, open Talos and choose Show my agent’s screen… in the Window menu at the top of the screen. In the window that opens, pick this thread under Thread agents, and answer it there. Then press Restart here to start it again',
  lookThere:
    "It stopped for a reason this version doesn't know. On your Mac, open Talos and choose Show my agent’s screen… in the Window menu at the top of the screen, to see what happened",
  rotate: `If you did not start Talos on a second computer on purpose, this Mac needs a new key. ${ADVANCED_STEP} on this Mac, run talos-app rotate.`,
  dialogHere: "This prompt can't be shown here. Answer it at the Mac.",
  dialogExpired: 'Expired. Nobody answered in time; your agent is still waiting at the Mac.',
}

/**
 * The way to pair, for a computer not known yet (every first pairing: an unpinned device gets no features). A Mac never
 * needs a command: its app shows the code.
 */
export const PAIR_WAYS = 'on a Mac, open the Talos app and use the code or setup link it shows'

/**
 * What the Mac app's own window does to sign in: the menu item connects it, no command and no link to copy. The items are
 * the app's MacWords.connectThisMac and, before setup is finished, OnboardingCopy.menuSetUp (a Swift test compares them).
 */
export const MAC_APP_CONNECT =
  'In the Talos menu bar item on this Mac, choose Connect this Mac…, or Set up Talos… if it says that.'
/** The button for the same in that window: the app makes the code and shows the four words in its small window. */
export const CONNECT_THIS_MAC = 'Connect this Mac'
export const AGENT_IS_HERE = 'Your agent is on this Mac. Connect this window to it.'
export const USE_A_LINK = 'Use a link or code instead'
/** A phone or another browser, for a Mac: the Mac makes the link. */
export const CONNECT_A_PHONE = 'Connect a phone…'
/** Where a Mac makes a phone's setup link after setup, in a sentence's middle ("…, on your Mac, open…"). */
export const phoneLinkStep = () => `on your Mac, open ${macPlace('accounts')} and press ${CONNECT_A_PHONE}`
export const macPhoneLink = () =>
  `${capital(phoneLinkStep())}, which shows a setup link to paste here. On a phone, you can scan the code it shows instead.`

export function hostSteps(host: Host | null): HostSteps {
  if (host === 'mac') return MAC_STEPS
  // A computer not known yet (also every first pairing: a device not pinned gets no features, and an older bridge may
  // still say 'windows' or 'linux'): the same talos-app commands, run on the computer itself.
  const unknownSteps: HostSteps = {
    keyFix: 'Tell the person who helps you with Talos.',
    keyDetail: `On your computer, ${SEND_KEY_LINE}`,
    superseded:
      'Talos on the older computer reconnects on its own within a minute or two. If it does not, restart Talos on your computer. If you did not start Talos on a second computer, run talos-app rotate on your computer.',
    asleep: (days) =>
      `Wake your computer and check that Talos is still running on it. Your messages wait on the server for up to ${days}.`,
    modQuiet:
      "If it doesn't answer you, restart Talos on your computer. That stops what it is doing and starts it again.",
    loginProof: "This device couldn't prove its key. Run talos-app enroll on your computer to set it up again.",
    answerThere:
      'It stopped at a question only your computer can show. On your computer, run talos-app supervise attach for this thread and answer it there. Then press Restart here to start it again',
    lookThere:
      "It stopped for a reason this version doesn't know. On your computer, run talos-app supervise attach for this thread to see what happened",
    rotate: 'If you did not start Talos on a second computer on purpose, run talos-app rotate on your computer.',
    dialogHere: "This prompt can't be shown here. Answer it at your computer.",
    dialogExpired: 'Expired. Nobody answered in time; your agent is still waiting at your computer.',
  }
  return {
    ...unknownSteps,
    // a computer not known yet may be a Mac: no command, the app's own way, or one marked as an Advanced step
    keyDetail: `${OWNER_ADVANCED_STEP} on your computer, ${SEND_KEY_LINE}`,
    superseded: `Talos on the older computer reconnects on its own within a minute or two. If it does not, that computer’s key is probably in use elsewhere, so it needs a new one. ${ADVANCED_STEP} on that computer, run talos-app rotate.`,
    loginProof: `This device couldn't prove its key. Set it up again: ${PAIR_WAYS}.`,
    answerThere:
      'It stopped at a question only your computer can show. Open Talos on your computer, show the agent’s screen and answer it there. Then press Restart here to start it again',
    lookThere:
      "It stopped for a reason this version doesn't know. Open Talos on your computer and show the agent’s screen to see what happened",
    rotate: `If you did not start Talos on a second computer on purpose, that computer needs a new key. ${ADVANCED_STEP} on that computer, run talos-app rotate.`,
  }
}

/**
 * The one step for a computer the server has never heard from: start Talos there. The menu items are the ones each app's
 * menu shows (a Mac's Start Talos).
 */
export function startStep(host: Host | null): string {
  if (host === 'mac')
    return 'Open the Talos menu on your Mac and choose Start Talos, or Restart my agent if Start is not there.'
  return 'On your computer, open Talos and start it.'
}

/** What the agent's computer is called on a label: "Mac", "Computer". */
export const computerLabel = (host: Host | null): string => (host === 'mac' ? 'Mac' : 'Computer')

/** placeWords for the host this screen is showing. */
export function usePlaceWords(): (text: string) => string {
  const host = useHost()
  return (text) => placeWords(text, host)
}

/** "your Mac" → "Your Mac", at the start of a sentence. */
export const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
