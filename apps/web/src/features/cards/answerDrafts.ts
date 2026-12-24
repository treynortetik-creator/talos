// What the owner picked or typed on a card and has not sent: the answers of a question card, a deny note, a revision note. Kept in
// memory so a hop to another thread (which unmounts the card) does not lose it. Each draft is held with the hash of the card it was
// written for (`renderedHash`, which covers the id and every question and option): a card whose content changed never gets it back.
// Memory only: a reload starts clean. Forgotten once an answer is sent (CardView puts it back if the
// answer comes back), when the card is settled and at session end. Small and bounded.
// A sign-in code is never kept here (SignInFields).
import { create } from 'zustand'

export type AnswerDraft = {
  /** A card of several questions: the picked option and the typed words, by question. */
  readonly picked: Readonly<Record<number, number>>
  readonly texts: Readonly<Record<number, string>>
  /** The one text box of any other card: a question's own words, a deny note or a revision note. */
  readonly text: string
  /** Whether that note's box is open. */
  readonly open: boolean
  /** The press that did not get through, as `unsentAnswer.ts` names it; null when there is none. */
  readonly unsent: string | null
}

const EMPTY: AnswerDraft = { picked: {}, texts: {}, text: '', open: false, unsent: null }
const MAX_DRAFTS = 50

type Kept = { hash: string; draft: AnswerDraft }
const useDrafts = create<{ kept: ReadonlyMap<string, Kept> }>(() => ({ kept: new Map() }))

const draftIn = (kept: ReadonlyMap<string, Kept>, id: string, hash: string): AnswerDraft => {
  const k = kept.get(id)
  return k?.hash === hash ? k.draft : EMPTY
}

export function loadAnswerDraft(id: string, hash: string): AnswerDraft {
  return draftIn(useDrafts.getState().kept, id, hash)
}

/** Change the draft of card `id` as it reads now (`hash`). A draft written for other content of the card is replaced, never merged. */
export function updateAnswerDraft(id: string, hash: string, change: (d: AnswerDraft) => Partial<AnswerDraft>): void {
  useDrafts.setState(({ kept }) => {
    const was = draftIn(kept, id, hash)
    const next = new Map(kept)
    next.delete(id) // the newest change goes last, so the oldest draft is the one dropped
    next.set(id, { hash, draft: { ...was, ...change(was) } })
    while (next.size > MAX_DRAFTS) next.delete(next.keys().next().value as string)
    return { kept: next }
  })
}

/** Forget the draft of card `id`; with a `hash`, only the one written for that content. */
export function forgetAnswerDraft(id: string, hash?: string): void {
  const k = useDrafts.getState().kept.get(id)
  if (!k || (hash !== undefined && k.hash !== hash)) return
  useDrafts.setState(({ kept }) => {
    const next = new Map(kept)
    next.delete(id)
    return { kept: next }
  })
}

/** Forget every draft; the session-end wipe runs this so a later session in the same tab never sees them. */
export function resetAnswerDrafts(): void {
  useDrafts.setState({ kept: new Map() })
}

/** The live draft of a card, shared by every view of it on screen, and the way to change it. */
export function useAnswerDraft(
  id: string,
  hash: string,
): [AnswerDraft, (change: (d: AnswerDraft) => Partial<AnswerDraft>) => void] {
  const draft = useDrafts((s) => draftIn(s.kept, id, hash))
  return [draft, (change) => updateAnswerDraft(id, hash, change)]
}
