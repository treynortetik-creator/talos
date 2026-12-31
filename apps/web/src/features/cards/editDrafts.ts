// An unsent card edit, kept in memory by card id so Back/Forward (which unmounts the card) does not discard what the owner
// typed. Memory only: a reload starts clean, and Cancel edit or a sent answer forgets it. Small and bounded.
import type { CardEditsT } from '@talos-app/protocol'
import type { EditDraft } from './logic.ts'

const MAX_DRAFTS = 50
const drafts = new Map<string, EditDraft>()

export function loadEditDraft(id: string): EditDraft | undefined {
  return drafts.get(id)
}

/** Remember the draft for `id`, or forget it when `draft` is null. */
export function saveEditDraft(id: string, draft: EditDraft | null): void {
  drafts.delete(id)
  if (!draft) return
  drafts.set(id, draft)
  while (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value as string)
}

// The Mac returns the approved hash, without the changed words. Keep recent edits from the ordinary
// card editor in this tab only, separate from unsent drafts. A sign-in answer never comes through here.
const sent = new Map<string, CardEditsT>()
export const sentEdits = (hash: string) => sent.get(hash)
export function rememberSentEdits(hash: string, edits: CardEditsT): void {
  sent.set(hash, edits)
  if (sent.size > MAX_DRAFTS) sent.delete(sent.keys().next().value as string)
}

/** The session-end wipe runs this so a later session in the same tab never sees these words. */
export function resetEditDrafts(): void {
  drafts.clear()
  sent.clear()
}
