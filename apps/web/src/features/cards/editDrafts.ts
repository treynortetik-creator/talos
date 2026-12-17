// An unsent card edit, kept in memory by card id so Back/Forward (which unmounts the card) does not discard what the owner
// typed. Memory only: a reload starts clean, and Cancel edit or a sent answer forgets it. Small and bounded.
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

/** Tests only. */
export function resetEditDraftsForTests(): void {
  drafts.clear()
}

/** Forget every unsent card edit; the session-end wipe runs this so a later session in the same tab never sees them. */
export function resetEditDrafts(): void {
  drafts.clear()
}
