// Every word the Browser panel shows, in one place. The panel is fixed app UI: nothing an agent writes can open it or fill it in.
import type { BrowserClosedWhy } from '@talos-app/protocol'
import { macWords } from '../../lib/hostWords.ts'

export const BROWSER_WORDS = {
  title: 'Browser',
  menu: 'Browser',
  opening: 'Opening the browser…',
  live: 'Live',
  point: 'Point at something',
  cancelPoint: 'Stop pointing',
  tapPart: 'Tap the part you want to ask about.',
  clickPart: 'Click the part you want to ask about.',
  retryPoint: 'Couldn’t get a picture. Try again.',
  changedPart: 'That part moved. Try again.',
  noPart: 'Couldn’t pick that part. Try another spot.',
  open: 'Open the browser',
  openAgain: 'Open again',
  close: 'Close',
  back: 'Back',
  forward: 'Forward',
  reload: 'Reload',
  address: 'Address',
  addressHint: 'Search or enter an address',
  newTab: 'New tab',
  closeTab: (title: string) => `Close tab ${title}`,
  tabs: 'Tabs',
  untitled: 'New tab',
  view: 'The page, live. Click it to type. Press Shift+Escape to leave it.',
  viewLabel: 'Live browser page',
  typeButton: 'Keyboard',
  typeInputLabel: 'Type into the page',
  hideKeyboard: 'Hide keyboard',
  keysLabel: 'Page keys',
  // states
  notRunning: "The browser isn't running on your Mac.",
  notInstalled: "The browser isn't installed on this Mac yet.",
  installing: (pct: number) => `Installing the browser… ${pct}%`,
  installButton: (mb: number) => `Install browser (about ${mb} MB)`,
  get macAway() {
    return macWords('Your Mac is offline.')
  },
  needsUpdate: 'Update Talos on your Mac to see its browser.',
  relayNeedsUpdate: 'This relay needs an update before it can show the browser.',
  unpinned: 'Waiting for your Mac to confirm this device.',
  loadFailed: "The browser view couldn't load. Try again.",
  noAnswer: 'Your Mac did not answer.',
  refusedUrl: 'Only web addresses (http or https) can be opened here.',
  notSentLabel: 'Not sent',
  tooFast: 'Too fast for the connection. Slow down a little.',
  unusable: 'Your Mac sent pictures this page cannot show, so the browser view closed.',
  outOfStep: 'Your clicks and your Mac got out of step, so the browser view closed.',
} as const

/** Why a view ended, in the owner's words (each is followed by the way to open again). `reason`: the Mac's own, when it has no browser. */
export function closedWords(why: BrowserClosedWhy | string, reason?: string, installableMb?: number): string {
  // the Mac can install it: the fixed words, or the Mac's own when an install just failed (its words say why and what to do)
  if (installableMb) return reason?.startsWith("Couldn't install the browser") ? reason : BROWSER_WORDS.notInstalled
  if (reason === 'Talos is restarting its browser.') return reason
  if (reason) return `${BROWSER_WORDS.notRunning.slice(0, -1)}: ${reason}`
  switch (why) {
    case 'lag':
      return 'The connection fell behind, so the view closed.'
    case 'gone':
      return BROWSER_WORDS.macAway
    case 'refused':
      return 'Your Mac refused this view.'
    case 'ended':
      return 'The browser view ended.'
    case 'socket_closed':
      return 'The connection dropped, so the view closed.'
    default:
      return 'The browser view ended.'
  }
}

/** The count of events that never left this page, as a line (a count only, never what they were). */
export function notSentWords(n: number): string | null {
  if (n <= 0) return null
  return n === 1 ? 'Not sent: 1 click or key. Do it again.' : `Not sent: ${n} clicks or keys. Do them again.`
}
