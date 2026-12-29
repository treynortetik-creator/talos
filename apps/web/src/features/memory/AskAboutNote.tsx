// "Ask about this note" on an open note: the owner picks a thread, and the note waits in that thread's message box as an
// attachment. Nothing is sent from here. The Mac checks the note again before the agent may open it.

import type { MessageRefT, ThreadT } from '@talos-app/protocol'
import { type RefObject, useState } from 'react'
import { useInRouterContext, useNavigate } from 'react-router'
import { useTalosClient } from '../../lib/client.ts'
import { coarsePointer } from '../../lib/native.ts'
import { IconChat, IconClose } from '../../ui/icons.tsx'
import { Button, Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from '../../ui/index.ts'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { attachNotes, noteChip, useComposerStore } from '../composer/composerStore.ts'
import type { TerminalQuote } from '../composer/terminalQuote.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import { ThreadKinds } from '../threads/projectGroups.tsx'
import { QuoteSelection } from '../threads/QuoteSelection.tsx'
import { threadUsedMs } from '../threads/quietThreads.ts'
import { splitProjectGroups } from '../threads/splitProjects.ts'
import { groupSubThreads, type ThreadGroup } from '../threads/subThreads.ts'
import { ThreadName } from '../threads/ThreadName.tsx'
import { hasRow } from '../threads/useThreads.ts'
import { MEMORY_TEXT } from './memoryText.ts'
import { rememberTitle } from './noteTitle.ts'

type Row = { t: ThreadT; parent?: string }

export function AskAboutNote({ name, memory }: { name: string; memory: MessageRefT }) {
  const [open, setOpen] = useState(false)
  const openThread = useOpenThread()
  const client = useTalosClient()
  const pick = (id: string) => {
    attachNotes(id, [noteChip(memory, name)])
    rememberTitle(client, memory, name)
    setOpen(false)
    openThread(id)
  }
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button variant="outline" className="mt-3 gap-2" data-testid="note-ask">
          <IconChat width={18} height={18} aria-hidden="true" />
          {MEMORY_TEXT.ask}
        </Button>
      </SheetTrigger>
      <ThreadPicker hint={MEMORY_TEXT.askHint} onPick={pick} />
    </Sheet>
  )
}

function useOpenThread() {
  const navigate = useNavigate()
  return (id: string) => {
    if (!coarsePointer()) useComposerStore.setState((s) => ({ replyFocus: { ...s.replyFocus, [id]: true } }))
    void navigate(`/t/${encodeURIComponent(id)}`)
  }
}

type SelectionProps = { listRef: RefObject<HTMLElement | null>; threadId?: string }

/** Files belong to a thread. For a note or a PDF in its own tab, choose the thread after selecting the passage. */
export function DocumentSelection(props: SelectionProps) {
  return useInRouterContext() ? <AskInThread {...props} /> : null
}

function AskInThread({ listRef, threadId }: SelectionProps) {
  const [quote, setQuote] = useState<TerminalQuote | null>(null)
  const openThread = useOpenThread()
  const put = (id: string, q: TerminalQuote) => {
    useComposerStore.getState().addQuotes(id, [q])
    setQuote(null)
    openThread(id)
  }
  return (
    <>
      <QuoteSelection listRef={listRef} onDocument={(q) => (threadId ? put(threadId, q) : setQuote(q))} />
      {quote && (
        <Sheet
          open
          onOpenChange={(open) => {
            if (!open) setQuote(null)
          }}
        >
          <ThreadPicker
            hint="The quote goes into the message box so you can ask your question."
            onPick={(id) => put(id, quote)}
          />
        </Sheet>
      )}
    </>
  )
}

function ThreadPicker({ hint, onPick }: { hint: string; onPick: (id: string) => void }) {
  return (
    <SheetContent data-testid="note-ask-threads">
      <div className="flex items-center justify-between gap-2">
        <SheetTitle className="m-0 font-display text-lg font-semibold">{MEMORY_TEXT.askWhere}</SheetTitle>
        <SheetClose
          aria-label={MEMORY_TEXT.close}
          className="-mr-2 grid size-11 shrink-0 place-items-center rounded-pill hover:bg-surface-2"
        >
          <IconClose />
        </SheetClose>
      </div>
      <SheetDescription className="m-0 mb-2 text-sm text-text-2">{hint}</SheetDescription>
      <Threads onPick={onPick} />
    </SheetContent>
  )
}

/** The agent's threads and the projects, the last one used first in each. The order is taken once, so no row moves under a finger. */
function Threads({ onPick }: { onPick: (id: string) => void }) {
  const { store } = useTalosClient()
  const workers = useWorkersStatus()
  const [kinds] = useState(() => {
    const s = store.getState()
    const used = (t: ThreadT) => threadUsedMs({ ...s, workers }, t)
    const rows = (groups: readonly ThreadGroup<ThreadT>[]): Row[] =>
      groups
        .flatMap((g): Row[] => [{ t: g.thread }, ...g.subs.map((t) => ({ t, parent: g.thread.name }))])
        .sort((a, b) => used(b.t) - used(a.t))
    const live = [...s.threads].filter((t) => hasRow(t, s.config?.default_thread)).sort((a, b) => a.order - b.order)
    const { agents, projects } = splitProjectGroups(groupSubThreads(live))
    return { agents: rows(agents), projects: rows(projects) }
  })
  return (
    <ThreadKinds {...kinds} tone="surface" className="pl-[calc(1.25rem+32px)]">
      {(rows, label) => (
        <ul aria-label={label} className="m-0 list-none p-0">
          {rows.map(({ t, parent }) => (
            <li key={t.id}>
              <button
                type="button"
                className="flex min-h-12 w-full items-center gap-3 rounded-button px-2 text-left hover:bg-surface-2"
                onClick={() => onPick(t.id)}
              >
                <ThreadIcon id={t.id} icon={t.icon} color={t.color} size={32} />
                <ThreadName thread={t} className="min-w-0 truncate" />
                {parent && (
                  <span data-mask className="ml-auto max-w-[45%] shrink-0 truncate text-xs text-text-2">
                    In {parent}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </ThreadKinds>
  )
}
