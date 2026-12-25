// Every word on the Nyx screen, in one place. Plain words: the owner reads these on a phone.
import { macWords } from '../../lib/hostWords.ts'

export const NYX_TEXT = {
  title: 'Nyx',
  intro: "Your team's memory lives in Nyx. Connect it here.",
  addressLabel: 'Nyx address',
  addressHint: 'The https address of your Nyx, for example https://nyx.example.com',
  connect: 'Connect',
  saving: 'Connecting…',
  cancel: 'Cancel',
  connectedTo: (host: string) => `Connected to ${host}`,
  open: 'Open Nyx',
  change: 'Change address',
  // Never "opened": a browser that blocks the new tab (a phone, after the save's round trip) still reports it as opened.
  saved: 'Saved. Next:',
  signIn: 'Sign in to Nyx',
  loading: 'Loading…',
  get macOffline() {
    return macWords("Your Mac is offline, so Nyx can't be connected now.")
  },
  notConnected: 'Not connected yet. You can connect Nyx once you are.',
  agentsTitle: 'Add Nyx to agents',
  agentsIntro:
    "Adds Nyx's two read tools, search and open, to the agent. It can read what you can read, and nothing else.",
  agentsOldMac: 'This needs a newer Talos on your Mac.',
  get agentsMacOffline() {
    return macWords('Your Mac is offline. This comes back when it does.')
  },
  agentsNotConnected: 'This device is not connected. This comes back when it is.',
  agentsCheck: 'Check again',
  agentsSignIn: 'Sign in to Nyx to finish',
  agentState: {
    off: 'Off',
    pending: 'Waiting',
    on: 'On',
    failed: 'Did not work',
    unavailable: 'Not available',
  } as Record<string, string>,
  usesMain: (agent: string) => `Uses ${agent}`,
  agentRemoved: 'Off. A running session keeps Nyx for up to 15 minutes, then it stops.',
  searchLabel: 'Search Nyx',
  search: 'Search',
  searching: 'Searching…',
  results: 'Nyx results',
  none: 'Nothing in Nyx matches that.',
  mine: 'Mine',
  company: 'Company',
  openPage: 'Open',
  back: 'Back to results',
  gone: 'This page is no longer available to you.',
  notSignedIn: 'Sign in to search your Nyx here.',
  signInStart: 'Sign in to Nyx',
  signedInDone: 'I have signed in',
  notYet: 'Not signed in yet.',
  waiting: 'Finish signing in in the Nyx page that opened, then come back.',
  signInLink: 'Open the page again',
  signOut: 'Sign out of Nyx',
  expired: 'Your Nyx sign-in ended. Sign in again.',
  slow: 'Nyx did not answer in time, or could not be reached. Open Nyx still works.',
  tryAgain: 'Try again',
  badAddress: 'Your Mac gave a sign-in address that is not your Nyx, so it was not opened.',
} as const
