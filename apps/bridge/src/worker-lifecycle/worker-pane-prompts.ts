// A tool permission, the agent's question or the usage-limit menu on a worker's pane, offered as a card and answered with ONE
// key (the Mac's WorkerPaneOffer.swift and WorkerPaneAnswer.swift; the screens are read by supervisor/pane-select.ts).
// worker-dialogs.ts calls in here: the offer lives in the same entry, and a tap reaches the key only after that module's
// checks (the answer file taken once, the owner's signature, this sighting, once).
//
// The offer: the Select's own rows held still for dialog_settle_s (the transcript above may repaint), tied to the exact screen
// (`paneBound`). The answer: no attached client typing, a fresh exact read of that same screen, then one key through the
// host's key guard, which reads the pane again itself. A key not seen to take the screen away is never reported as pressed.
import { keyNotSent, WORKER_TIMING, type WorkerDialogT } from '@talos-app/protocol'
import type { PaneKey } from '../supervisor/key-guard.ts'
import {
  offeredOptions,
  type PaneScreen,
  readPaneSelect,
  rowForOption,
  takesDigits,
} from '../supervisor/pane-select.ts'
import type { DialogDeps, DialogPane, OfferTarget, Outcome } from './worker-dialogs.ts'
import { DIALOG_UNSENT_MEMORY_S, newDialogId, offerRanOut } from './worker-dialogs.ts'

export const isPaneKind = (kind: string): kind is PaneScreen['kind'] =>
  kind === 'tool_permission' || kind === 'agent_question' || kind === 'usage_limit'

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])

/** A screen a card can answer here: it has a button, and a number key would choose a row (not be typed into a text field). */
const answerable = (s: PaneScreen) => offeredOptions(s).length > 0 && (s.kind === 'usage_limit' || takesDigits(s))

/**
 * One look at the pane. True when it shows one of these (or the offer for one is still standing): nothing else then ends or
 * replaces the offer. A host that cannot send a pane key is offered nothing, so its thread keeps the line.
 */
export function syncPane(
  d: DialogDeps,
  t: OfferTarget,
  pane: DialogPane,
  rows: readonly string[],
  end: () => void,
): boolean {
  if (!pane.sendPaneKey) return false
  const o = t.offer
  const now = d.now()
  const cur = t.dialog()
  const offered = cur !== undefined && isPaneKind(cur.kind)
  const s = readPaneSelect(rows)
  if (!s) {
    o.paneSeen = null
    if (!offered) return false
    o.paneGoneSince ??= now
    // it left and may come back reading the same, as another ask: no tap for the old card, and a new one once it holds still
    o.disturbed = true
    // a redraw for a moment is not the end
    if (now - o.paneGoneSince >= WORKER_TIMING.dialog_settle_s) end()
    return true
  }
  o.paneGoneSince = null
  const since = o.paneSeen === s.bound ? o.paneSince : now
  // another screen in the offered one's place (or in a known dialog's): that offer ends, and a tap for it presses nothing
  if (cur && (!offered || (o.paneBound !== s.bound && o.enterUnsentFor === null))) end()
  o.paneSeen = s.bound
  o.paneSince = since
  if (now - o.paneSince < WORKER_TIMING.dialog_settle_s) return true
  if (answerable(s)) offerPane(d, t, s)
  else dropDeadOffer(d, t, s, end)
  return true
}

/**
 * A pane card whose screen is not known right now: this look could not read it, or what shows after a disturbance has not held
 * still yet. The next settled look offers it anew or ends it, so for that long no line is due.
 */
export function paneUnsure(d: DialogDeps, o: OfferTarget['offer']): boolean {
  if (o.paneGoneSince !== null) return true
  return o.disturbed && o.paneSeen !== null && d.now() - o.paneSince < WORKER_TIMING.dialog_settle_s
}

/**
 * A settled screen no card can answer: an offer that can no longer be answered either (disturbed, run out, or made for another
 * screen) ends, so nothing holds the thread's line. One that only waits for the cursor to leave a text field stays.
 */
function dropDeadOffer(d: DialogDeps, t: OfferTarget, s: PaneScreen, end: () => void): void {
  const o = t.offer
  const cur = t.dialog()
  if (!cur) return
  const other = o.paneBound !== s.bound
  // the same screen inside the memory of a key that may have landed
  if (!other && o.enterUnsentFor === cur.id && d.now() < o.enterUnsentUntil) return
  if (other || o.disturbed || offerRanOut(cur, d.wallMs())) end()
}

function offerPane(d: DialogDeps, t: OfferTarget, s: PaneScreen): void {
  const o = t.offer
  const cur = t.dialog()
  const options = offeredOptions(s)
  const same =
    cur !== undefined &&
    cur.kind === s.kind &&
    cur.subject === s.subject &&
    sameList(cur.options, options) &&
    o.paneBound === s.bound
  // inside the memory of a key that may have landed: neither answerable nor offered again yet
  if (same && o.enterUnsentFor === cur.id && d.now() < o.enterUnsentUntil) return
  const nowMs = d.wallMs()
  if (same && !o.disturbed && o.enterSentFor !== cur.id && o.sinceAwake !== null && !offerRanOut(cur, nowMs)) return
  t.setDialog({
    id: newDialogId(),
    kind: s.kind,
    subject: s.subject,
    options,
    cursor: null,
    seen_at: new Date(nowMs).toISOString(),
    expires_at: new Date(nowMs + WORKER_TIMING.card_lifetime_s * 1000).toISOString(),
  })
  o.paneBound = s.bound
  o.sinceAwake = d.now()
  o.disturbed = false
  o.misses = 0
  o.enterUnsentFor = null
  d.audit('worker_dialog_offered', { thread: t.id, kind: s.kind })
}

/** What the press needs of worker-dialogs.ts: its typing check and its pauses. */
export type PaneSteps = {
  d: DialogDeps
  typingBlocks(pane: DialogPane): Promise<boolean>
  sleep(ms: number): Promise<void>
}

/** How long the answered screen gets to leave the pane (polls of ECHO_POLL_MS). */
const ECHO_POLLS = 40
const ECHO_POLL_MS = 50

const nothing = (reason: 'screen_changed' | 'unconfirmed' = 'screen_changed'): Outcome => ({
  outcome: 'nothing_pressed',
  reason,
})

/** The one key of a verified tap: `choice` is the card's button, `label` the words the owner signed for it. */
export async function pressPane(
  steps: PaneSteps,
  t: OfferTarget,
  pane: DialogPane,
  offer: WorkerDialogT,
  choice: number,
  label: string,
): Promise<Outcome> {
  const send = pane.sendPaneKey?.bind(pane)
  const bound = t.offer.paneBound
  if (!send || bound === null || offer.options[choice] !== label) return nothing()
  /** The offered screen as the pane shows it now; undefined when the pane cannot be read, null when it is not on it. */
  const look = async (): Promise<PaneScreen | null | undefined> => {
    const rows = await pane.visibleRows()
    if (rows === null) return undefined
    const s = readPaneSelect(rows)
    return s && s.kind === offer.kind && s.bound === bound && sameList(offeredOptions(s), offer.options) ? s : null
  }
  const keyFor = (s: PaneScreen): PaneKey | null => {
    if (s.kind === 'usage_limit') return { type: 'pane', kind: s.kind, bound }
    const row = rowForOption(s, choice)
    const number = row === null ? undefined : s.rows[row]?.number
    return takesDigits(s) && number !== undefined ? { type: 'pane', kind: s.kind, bound, number } : null
  }
  // the typing check and a read, then both again straight before the key
  let key: PaneKey | null = null
  for (let i = 0; i < 2; i++) {
    if (await steps.typingBlocks(pane)) return nothing()
    const s = await look()
    key = s ? keyFor(s) : null
    if (!key) return nothing()
  }
  const sent = await send(key as PaneKey)
  if (keyNotSent(sent)) return nothing()
  if (sent === 'sent') {
    // two looks in a row without the screen: one capture caught mid-redraw is not the prompt gone
    let gone = 0
    for (let i = 0; i < ECHO_POLLS; i++) {
      await steps.sleep(ECHO_POLL_MS)
      gone = (await look()) === null ? gone + 1 : 0
      if (gone === 2) {
        t.offer.enterSentFor = offer.id
        return { outcome: 'pressed', choice, label }
      }
    }
  }
  // it may have landed (a timeout), or the screen is still there: no second key for this card, and after a short memory the
  // same screen is offered again as a new sighting
  t.offer.disturbed = true
  t.offer.enterUnsentFor = offer.id
  t.offer.enterUnsentUntil = steps.d.now() + DIALOG_UNSENT_MEMORY_S
  steps.d.audit('worker_pane_send_unconfirmed', { thread: t.id, kind: offer.kind })
  return nothing('unconfirmed')
}
