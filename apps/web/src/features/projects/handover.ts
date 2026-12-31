// "Make it a project": the agent writes the handover note as its answer in the thread, the person reads and changes it, and the Mac writes
// it into the new folder as HANDOVER.md in the same step that moves the thread (HANDOVER_KEY in packages/protocol/src/projects.ts).
import {
  HANDOVER_FILES_KEY,
  HANDOVER_KEY,
  type HandoverFile,
  type MessageT,
  PROJECTS_FEATURE,
  projectIssue,
  projectOf,
  type ThreadT,
} from '@talos-app/protocol'
import { useMemo } from 'react'
import { create } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { useFeature } from '../../lib/v2Client.ts'

/** What the person's message asks for. It is sent as their own words and stays in the thread. */
export const handoverAsk = (project: string): string =>
  [
    `This thread becomes the project “${project}”. Whoever works on it next starts fresh and has only your note, so please write a handover note.`,
    '',
    'Answer with the note alone, in one message, starting with the heading “Handover”. Use these headings: Goal, Decisions, Where things stand, Open questions, Files, Next step. Under Files put each file the project needs on a line of its own: its full path between backticks, then what it is. Name single files, no folders. Only files in the main agent’s folder or sent in this chat are copied; say which lie elsewhere. Keep it under 8,000 characters, leave out personal things the project doesn’t need, and change no files.',
  ].join('\n')

const PARTS = ['Goal', 'Decisions', 'Where things stand', 'Open questions', 'Files', 'Next step']
/** What stands in the box when the person writes the note without the agent. */
export const EMPTY_HANDOVER = PARTS.join('\n\n')

const TITLE = /^(?:#{1,6}[ \t]*\**Handover\b.*|\*\*Handover\b[^*\n]*\*\*:?[ \t]*|\**Handover\**:?[ \t]*)$/im
/** Each line outside a code block, changed; the lines inside one stay as they are. */
const eachLine = (note: string, change: (line: string) => string): string => {
  let code = false
  return note
    .split('\n')
    .map((l) => {
      const fence = /^\s*(```|~~~)/.test(l)
      if (fence) code = !code
      return code || fence ? l : change(l)
    })
    .join('\n')
}
export const plainHeading = (line: string): string =>
  /^ {0,3}#{1,6}[ \t]+/.test(line) ? line.replace(/^ {0,3}#{1,6}[ \t]+/, '').replace(/[ \t]+#+[ \t]*$|\*\*/g, '') : line

/** The note as the person reads and changes it: headings are plain lines, and its title is left out. */
export const shownNote = (note: string): string => eachLine(note.replace(TITLE, ''), plainHeading).trim()

/** The note for the file: its title, and its headings as headings again: the ones asked for, and those the agent's own note had. */
export function noteForFile(shown: string, written: string | null): string {
  const headings = new Map(PARTS.map((h) => [h, `## ${h}`]))
  eachLine((written ?? '').replace(TITLE, ''), (l) => {
    const h = plainHeading(l)
    if (h !== l && h.trim()) headings.set(h.trim(), l.trim())
    return l
  })
  return `# Handover\n\n${eachLine(shown.trim(), (l) => headings.get(l.trim()) ?? l)}`
}

/** The note in an answer: from its heading on. Null: this answer is not the note. */
export function noteIn(text: string | null | undefined): string | null {
  const at = TITLE.exec(text ?? '')
  return at ? (text ?? '').slice(at.index).trim() : null
}

/** Without a note this long after asking, the page offers to ask once more. */
export const NOTE_LATE_MS = 5 * 60_000

/** The agent's note after the message that asked for it. */
export function noteAfter(messages: readonly MessageT[], askedId: string): string | null {
  const asked = messages.findIndex((m) => m.id === askedId)
  if (asked < 0) return null
  for (const m of messages.slice(asked + 1)) {
    const note = m.author === 'agent' ? noteIn(m.text) : null
    if (note) return note
  }
  return null
}

/** What was asked and typed, by thread: leaving the screen and coming back loses nothing. Gone with the page. */
export type HandoverDraft = {
  askedId?: string
  askedAt?: number
  note?: string
  /** The ticks the person changed, by the file's key (comingFiles.ts). */
  ticks?: Record<string, boolean>
}
export const useHandovers = create<Record<string, HandoverDraft>>(() => ({}))
export const setHandover = (threadId: string, d: HandoverDraft | null): void =>
  useHandovers.setState(({ [threadId]: _was, ...rest }) => (d ? { ...rest, [threadId]: d } : rest), true)

/** The thread as a project in `cwd`, in the whole list; with `note` for `wireThreads`' `always`. */
export const asProject = (threads: readonly ThreadT[], id: string, cwd: string): ThreadT[] =>
  threads.map((t) =>
    t.id === id
      ? {
          ...t,
          session: 'dedicated',
          session_opts: { ...t.session_opts, cwd, project: true } as NonNullable<ThreadT['session_opts']>,
        }
      : t,
  )
export const withNote = (id: string, note: string, files: readonly HandoverFile[]) =>
  new Map([[id, { [HANDOVER_KEY]: note, ...(files.length > 0 ? { [HANDOVER_FILES_KEY]: files } : {}) }]])

/** Whether "Make it a project" shows for this thread, and why it can't be tapped when it does. Undefined: it does not show. */
export function useCanBecomeProject(thread: ThreadT): { why: string | null } | undefined {
  const on = useFeature(PROJECTS_FEATURE)
  const threads = useTalos((s) => s.threads)
  const main = useTalos((s) => s.config?.default_thread)
  return useMemo(() => {
    if (on === 'off' || main === undefined || thread.archived || thread.kind === 'system' || thread.id === main) return
    if (thread.agent !== undefined || projectOf(thread)) return
    const after = { threads: asProject(threads, thread.id, '/'), default_thread: main }
    return { why: projectIssue({ threads }, after, { owner: true, macSupports: true }) }
  }, [on, threads, main, thread])
}
