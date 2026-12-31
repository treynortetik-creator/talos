// The first start: the one question a new person gets, and the words of the setup interview the app draws in a way of its own. The Mac
// asks the question as an ordinary message with choices (apps/bridge/src/onboarding-hello.ts); the app shows it as a screen, and an
// older app as buttons in the chat. The interview's words are the kit's talos-interview skill's: change them in both places.
import type { MessageT } from './models.ts'

export const START_QUESTION = 'How do you want to start?'
/** What works at once: the screen's main choices, sent as an answer. Not in START_CHOICES, or an app and a Mac of different versions miss the screen. */
export const START_TASKS = ['Write a message', 'Plan my day', 'Make a checklist'] as const
export const START_OWN_AGENT = 'Set up my own agent'
export const START_PROJECT = 'Start a project'
/** Only an older app still shows this one. */
export const START_BOTH = 'Both'
export const START_CHOICES = [START_OWN_AGENT, START_PROJECT, START_BOTH]
/** What closing the question answers: the greeting follows. Never one of its choices. */
export const START_LATER = 'Not now'

/** The three small tasks under the greeting that follows. */
export const HELLO_CHOICES = ['Write a message', 'Plan my day', 'Make a checklist']

/** Under every question of the interview, always the last choice. */
export const STOP_HERE = 'Stop here'
/** The interview's first question. */
export const NAME_QUESTION = 'What do you want to call me?'
export const KNOWN_CHOICES = ['Looks right', 'Change something']

type Asked = Pick<MessageT, 'author' | 'text' | 'choices'>
const sameChoices = (m: Asked, choices: readonly string[]) =>
  m.choices?.length === choices.length && choices.every((c, i) => m.choices?.[i] === c)

export const isStartQuestion = (m: Asked): boolean =>
  m.author === 'agent' && m.text === START_QUESTION && sameChoices(m, START_CHOICES)

/** A press on one of setup's own buttons: what the agent says to it is the next question, not an answer yet. */
export const isStartPress = (text: string | undefined): boolean =>
  text !== undefined && [...START_CHOICES, START_LATER, ...HELLO_CHOICES].includes(text)

/** The button that ends the interview of someone who chose Both. */
export const isProjectOffer = (m: Asked): boolean => sameChoices(m, [START_PROJECT])

export const isKnownSummary = (m: Asked): boolean => sameChoices(m, KNOWN_CHOICES)

/** "This is what I know now" as its first line and its rows (`- **You:** Robin.`), or null when it is written in any other way. */
export function knownSummary(m: Asked): { lead: string; rows: Array<[string, string]> } | null {
  if (!isKnownSummary(m)) return null
  const [lead, ...lines] = (m.text ?? '').split('\n').filter((l) => l.trim())
  const rows = lines.map((l) => /^[-*] \*\*([^*]+?):?\*\*:? +(.+)$/.exec(l.trim()))
  if (!lead || rows.length === 0 || rows.some((r) => !r)) return null
  return { lead, rows: rows.map((r) => [r?.[1] ?? '', r?.[2] ?? '']) }
}
