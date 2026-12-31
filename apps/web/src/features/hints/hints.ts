// Hints on first use: when a hint is due, where it points and what it says. Add one by adding a row to HINTS. Each shows once
// per person (all devices) and at most one a day, kept as rows of the synced `snoozed` config (see snooze.ts). Hint.tsx draws it.
import { drivingActive, type MessageT, NAME_QUESTION, STOP_HERE, type ThreadT } from '@talos-app/protocol'
import { useTalos } from '../../lib/client.ts'
import { useAwaitingOwner } from '../cards/useAwaitingOwner.ts'
import { loadSnoozed, setSnooze } from '../home/snooze.ts'
import { quotesAtSelection } from '../threads/QuoteSelection.tsx'

export type Ctx = {
  messages: readonly MessageT[]
  working: boolean
  phone: boolean
  canSideChat: boolean
  hasSide: boolean
  draw: boolean
}
type HintDef = {
  id: string
  words: (c: Ctx) => string
  at: (c: Ctx) => string | null
  side: 'top' | 'bottom'
  end?: true
}

const LONG_REPLY = 1200
const FOREVER = Date.UTC(2100, 0, 1)
const QUICK = 'Quick question meanwhile?'

export const HINTS: readonly HintDef[] = [
  {
    id: 'quote',
    side: 'bottom',
    end: true, // under the text, at the right end, where the line of time and buttons is free
    words: () => 'Select any words in a reply to ask about just that part.',
    // the reply that just ended is the third long one (or a later one) in this chat
    at: (c) => {
      // an answer to a part of a reply: this person knows it already
      if (c.messages.some((m) => m.author === 'owner' && m.reply_to)) return null
      const last = c.messages.at(-1)
      const long = c.messages.filter((m) => m.author === 'agent' && (m.text?.length ?? 0) > LONG_REPLY)
      return quotesAtSelection() && last && long.length >= 3 && long.at(-1) === last
        ? `[data-msg-id="${last.id}"] [data-quote-author] > div > :not([data-testid="msg-quote"])`
        : null
    },
  },
  {
    id: 'draw',
    side: 'top',
    words: () => 'Use the pencil to circle what you mean.',
    at: (c) => (c.draw ? '[data-draw]' : null), // the pencil of a PNG, JPEG or WebP in the message box
  },
  {
    id: 'sidechat',
    side: 'bottom',
    words: (c) =>
      c.phone ? `${QUICK} Hold this chat in the menu, choose Side chat.` : `${QUICK} Start a Side chat here.`,
    at: (c) => {
      const say = c.messages.filter((m) => m.author !== 'system').slice(-2) // written again while the agent works
      const again = say.length === 2 && say.every((m) => m.author === 'owner')
      return c.working && again && c.canSideChat && !c.hasSide
        ? c.phone
          ? '[data-phone-opener="menu"]'
          : '[data-thread-menu]'
        : null
    },
  },
]

const TODAY = 'hint:today'
const key = (id: string) => `hint:${id}`
const endOfDay = () => new Date().setHours(24, 0, 0, 0)

/** Whether a hint may show now: not shown before, not used, and none yet today. */
export const mayShow = (id: string) => {
  const kept = loadSnoozed(Date.now())
  return !kept.has(key(id)) && !kept.has(TODAY)
}
/** The hint showed. */
export const showed = (id: string) => {
  setSnooze(key(id), FOREVER)
  setSnooze(TODAY, endOfDay())
}
/** The person used the feature: no hint for it, and one on screen goes. */
export function hintUsed(id: string) {
  if (!loadSnoozed(Date.now()).has(key(id))) setSnooze(key(id), FOREVER)
  dispatchEvent(new CustomEvent('talos-hint-used', { detail: id }))
}

/** Something that keeps hints away: setup unfinished, a card or a question waiting, an open first-start or notification card, offline, driving. */
export function useHintsBlocked(): boolean {
  const waiting = useAwaitingOwner().length > 0
  const away = useTalos((s) => !s.config || s.connection !== 'online' || !s.devicePinned)
  const driving = useTalos((s) => !!s.config && drivingActive(s.config, Date.now()))
  // the setup interview still asks for the agent's name
  const setup = useTalos((s) =>
    Object.values(s.messages).some((all) => {
      const last = all?.at(-1)
      return last?.author === 'agent' && last.choices?.at(-1) === STOP_HERE && !!last.text?.endsWith(NAME_QUESTION)
    }),
  )
  return waiting || away || driving || setup
}
export const blockedOnScreen = () => document.querySelector('[data-hint-block]') !== null
export const sideChatExists = (threads: readonly ThreadT[]) => threads.some((t) => t.parent_id)
