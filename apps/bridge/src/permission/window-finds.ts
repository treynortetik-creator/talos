// What the app's page says on the face of a permission card, for the Mac's small window (local-chat.ts), which has no page: the same
// functions, so the two can't differ. No explanation reaches the window, so its lines are those of a card without one.
import { BLIND_FIND, type CardT, findSentence, PERMISSION_DEFAULT_NO_WARNING, toolOf } from '@talos-app/protocol'
import { authorWords, knows, PLAN_ACCESS_TEXT, plainSentence, plainWarnings } from '@talos-app/protocol/plain-call'
import { faceWords, talosToolWordsOf } from '@talos-app/protocol/talos-tool-words'

const CANT_TELL = "Talos can't tell what this does."
/** A longer sentence is left out: the lines stand above the part that scrolls, and the whole call is in there. */
const SAID_MAX = 400

/** One line each: whose question it is when it is not the main chat's, what the call does, and every warning, the strongest first. */
export function windowFinds(card: CardT, otherThread?: string): string[] {
  const asks = otherThread === undefined ? [] : [`Asked in \u201c${otherThread}\u201d.`]
  try {
    const plan = toolOf(card) === 'ExitPlanMode'
    const raw = plan ? undefined : talosToolWordsOf(card)
    const words = raw && faceWords(raw)
    const own = plan || words ? null : plainSentence(card)
    const sure = words ? !words.unsure : plan || knows(card, own) === 'said'
    const whole = words ? [`${words.title.replace(/\?$/, '')}.`, ...words.lines].join(' ') : own
    const said = !sure ? CANT_TELL : whole !== null && whole.length <= SAID_MAX ? whole : null
    const warnings = plainWarnings(card, { kind: 'none' }, !sure)
      // these two are said already: by the line above, and by the card's own warning
      .filter((w) => (sure || w.text !== BLIND_FIND) && (w.id !== 'default-no' || !isCareful(card)))
      .map((w) => w.text)
    return [
      ...asks,
      ...(said === null ? [] : [said]),
      ...warnings,
      ...(plan ? [PLAN_ACCESS_TEXT] : []),
      ...(card.seen?.author ? [authorWords(card.seen.author)] : []),
    ]
  } catch {
    // the question still has to stand there, with what Talos saw
    return [...asks, CANT_TELL, ...(card.seen?.finds ?? []).map(findSentence)]
  }
}
const isCareful = (card: CardT): boolean => card.warning === PERMISSION_DEFAULT_NO_WARNING
