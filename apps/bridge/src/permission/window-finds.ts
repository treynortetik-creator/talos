// What the app's page says on the face of a permission card, for the Mac's small window (local-chat.ts), which has no page: the same
// functions, so the two can't differ. No explanation reaches the window, so its lines are those of a card without one.
import {
  BLIND_FIND,
  type CardT,
  EXPLAIN_FAILED_TEXT,
  findSentence,
  PERMISSION_DEFAULT_NO_WARNING,
  toolOf,
} from '@talos-app/protocol'
import {
  agentSays,
  authorWords,
  knows,
  PLAN_ACCESS_TEXT,
  plainSentence,
  plainTitle,
  plainWarnings,
} from '@talos-app/protocol/plain-call'
import { faceWords, talosToolWordsOf } from '@talos-app/protocol/talos-tool-words'

/** What the window has room for above the part that scrolls (LocalCard.swift `seenMax`). */
const LINES_MAX = 6
/** A longer sentence is left out: the lines stand above the part that scrolls, and the whole call is in there. */
const SAID_MAX = 400

/** The title the page shows. The window has names of its own for Claude's everyday tools (LocalCard.swift). */
export function windowTitle(card: CardT): string {
  try {
    const words = talosToolWordsOf(card)
    return toolOf(card) === 'ExitPlanMode' ? 'Review the plan' : words ? faceWords(words).title : plainTitle(card)
  } catch {
    return 'Allow this request?'
  }
}

/** One line each: whose question it is when it is not the main chat's, what the call does, and every warning, the strongest first. */
export function windowFinds(card: CardT, otherThread?: string): string[] {
  const asks = otherThread === undefined ? [] : [`Asked in \u201c${otherThread}\u201d.`]
  try {
    const plan = toolOf(card) === 'ExitPlanMode'
    const raw = plan ? undefined : talosToolWordsOf(card)
    const words = raw && faceWords(raw)
    const own = plan || words ? null : plainSentence(card)
    const sure = words ? !words.unsure : plan || knows(card, own) === 'said'
    // the title says what a call without lines does
    const whole = words ? words.lines.join(' ') || null : own
    const said = !sure ? EXPLAIN_FAILED_TEXT : whole !== null && whole.length <= SAID_MAX ? whole : null
    const warnings = plainWarnings(card, { kind: 'none' }, !sure)
      // these two are said already: by the line above, and by the card's own warning
      .filter((w) => (sure || w.text !== BLIND_FIND) && (w.id !== 'default-no' || !isCareful(card)))
      .map((w) => w.text)
    const lines = [
      ...asks,
      ...(said === null ? [] : [said]),
      ...warnings,
      ...(plan ? [PLAN_ACCESS_TEXT] : []),
      ...(card.seen?.author ? [authorWords(card.seen.author)] : []),
    ]
    // right under that line, and never in the place of what Talos saw itself: the part that scrolls has these words too
    const agent = sure ? null : agentSays(card)
    return agent === null || lines.length >= LINES_MAX ? lines : lines.toSpliced(asks.length + 1, 0, agent)
  } catch {
    // the question still has to stand there, with what Talos saw
    return [...asks, EXPLAIN_FAILED_TEXT, ...(card.seen?.finds ?? []).map(findSentence)]
  }
}
const isCareful = (card: CardT): boolean => card.warning === PERMISSION_DEFAULT_NO_WARNING
