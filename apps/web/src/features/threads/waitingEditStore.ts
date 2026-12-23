// What the strip of waiting messages and the message box share while one of them is edited.
import { create } from 'zustand'
import type { WaitingAnswer } from '../../lib/v2Client.ts'

/** Said when the agent read the message before the change reached it. */
export const ALREADY_HAS_IT = 'Claude already has this one'

/** `stashed`: the saved draft that held the box's words before. `resumed`: read back from storage, not yet checked with the Mac. */
export type WaitingEdit = { id: string; was: string; stashed?: string; resumed?: boolean }
/** An edit that is over, until its thread's box has let go of `words` and taken `stashed` back. */
export type EndedEdit = { words: string; stashed?: string }

type State = {
  edits: Record<string, WaitingEdit | undefined>
  ended: Record<string, EndedEdit | undefined>
  problems: Record<string, string | undefined>
  /** The Mac's latest answer to a change made from the message box: the strip takes its list from it. */
  answers: Record<string, WaitingAnswer | undefined>
  /** The messages the strip shows right now: the chat leaves out exactly these, so each stands in one of the two, never in neither. */
  inStrip: Record<string, readonly string[] | undefined>
  setEdit: (threadId: string, edit: WaitingEdit | undefined) => void
  setEnded: (threadId: string, ended: EndedEdit | undefined) => void
  setProblem: (threadId: string, problem: string) => void
  setAnswer: (threadId: string, answer: WaitingAnswer) => void
  setInStrip: (threadId: string, ids: readonly string[] | undefined) => void
}

export const useWaitingEditStore = create<State>()((set) => ({
  edits: {},
  ended: {},
  problems: {},
  answers: {},
  inStrip: {},
  setEdit: (threadId, edit) => set((s) => ({ edits: { ...s.edits, [threadId]: edit } })),
  setEnded: (threadId, ended) => set((s) => ({ ended: { ...s.ended, [threadId]: ended } })),
  setProblem: (threadId, problem) => set((s) => ({ problems: { ...s.problems, [threadId]: problem } })),
  setAnswer: (threadId, answer) => set((s) => ({ answers: { ...s.answers, [threadId]: answer } })),
  setInStrip: (threadId, ids) => set((s) => ({ inStrip: { ...s.inStrip, [threadId]: ids } })),
}))
