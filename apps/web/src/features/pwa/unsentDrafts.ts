// Drafts that only this page's memory holds, outside the composer: an unsent card answer or edit, and unsaved Settings > Agent
// edits. Each outlives its screen, so nothing on screen shows it, and a reload would drop it. UpdateReady asks before it
// reloads by itself.
import type { ClientState } from '../../lib/client.ts'
import { agentDraftUnsaved } from '../agent-config/draftStore.ts'
import { loadAnswerDraft } from '../cards/answerDrafts.ts'
import { loadEditDraft } from '../cards/editDrafts.ts'
import { editsFromDraft, needsOwnerNow, renderedHash } from '../cards/logic.ts'

/**
 * Something the owner typed or picked would be lost. A card counts only while it can still be answered: a draft for one that
 * was settled elsewhere or has expired can never be sent, and must not hold the update back for good.
 */
export function hasUnsentDrafts(s: Pick<ClientState, 'cards' | 'config' | 'clockOffset'>, nowMs = Date.now()): boolean {
  if (agentDraftUnsaved(s.config)) return true
  const relayNow = nowMs + (s.clockOffset ?? 0) // card expiry is on the relay's clock
  return s.cards.some((card) => {
    if (!needsOwnerNow(card, relayNow)) return false
    const edit = loadEditDraft(card.id)
    if (edit && editsFromDraft(card, edit)) return true
    const { picked, texts, text, unsent } = loadAnswerDraft(card.id, renderedHash(card))
    if (unsent !== null) return true // the line that says so must not go with a reload
    return Object.keys(picked).length > 0 || [text, ...Object.values(texts)].some((t) => t.trim() !== '')
  })
}
