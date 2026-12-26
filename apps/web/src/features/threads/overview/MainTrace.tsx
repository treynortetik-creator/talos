import { MAIN_TRACE_FEATURE, type TraceEventT } from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { type TalosClient, useTalos, useTalosClient } from '../../../lib/client.ts'
import { useFeature } from '../../../lib/v2Client.ts'
import { IconBook } from '../../../ui/icons.tsx'
import { Button, Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from '../../../ui/index.ts'
import { CURTAIN_LINE, CURTAIN_TITLE, CurtainSheet } from '../../curtain/CurtainSheet.tsx'
import { useTraceId } from '../../curtain/entry.tsx'
import { useCurtainListed } from '../../curtain/useCurtain.ts'
import { PHONE_QUERY } from '../../phone/PhoneChrome.tsx'
import { useMediaQuery } from '../../settings/useMedia.ts'
import { useAgentName } from '../useThreads.ts'

function EventRow({ event }: { event: TraceEventT }) {
  const { at, kind, seq: _, ...fields } = event
  const detail =
    typeof fields.text === 'string'
      ? fields.text
      : typeof fields.diff === 'string'
        ? fields.diff
        : JSON.stringify(fields, null, 2)
  return (
    <li className="border-b border-line py-3">
      <div className="flex justify-between gap-2 text-sm text-text-2">
        <span>{kind}</span>
        <time dateTime={at}>{new Date(at).toLocaleTimeString()}</time>
      </div>
      <pre className="whitespace-pre-wrap break-words text-sm [overflow-wrap:anywhere]">{detail}</pre>
    </li>
  )
}

function TracePage({ read }: { read: NonNullable<TalosClient['readMainTrace']> }) {
  const agent = useAgentName()
  const [history, setHistory] = useState([0])
  const [events, setEvents] = useState<TraceEventT[]>([])
  const [next, setNext] = useState<number | null>(null)
  const [error, setError] = useState(false)
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let active = true
    let cursor = history.at(-1) ?? 0
    let timer: ReturnType<typeof setTimeout>
    setEvents([])
    setNext(null)
    setError(false)
    setLoading(true)
    const load = async () => {
      try {
        const page = await read(cursor)
        if (!active) return
        setLoading(false)
        if (page.events.length) {
          setEvents((previous) => [...previous, ...page.events].slice(-50))
          cursor = page.next_seq
        }
        if (page.has_more) setNext(cursor)
        else timer = setTimeout(() => void load(), 10_000)
      } catch {
        if (active) {
          setError(true)
          setLoading(false)
        }
      }
    }
    void load()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [read, history])
  return (
    <>
      {loading && <p role="status">Reading {agent}’s trace…</p>}
      {error && (
        <p role="status">
          {agent}’s trace could not be read.{' '}
          <Button onClick={() => setHistory((current) => [...current])}>Try again</Button>
        </p>
      )}
      {!loading && !error && !events.length && <p>No events yet.</p>}
      <ol className="m-0 list-none p-0">
        {events.map((e) => (
          <EventRow key={e.seq} event={e} />
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        {history.length > 1 && <Button onClick={() => setHistory((h) => h.slice(0, -1))}>Previous page</Button>}
        {next !== null && <Button onClick={() => setHistory((h) => [...h, next])}>Next page</Button>}
      </div>
    </>
  )
}

/** The phone's way to "Behind the curtain" (a computer has it in the thread's menu), and the older view of a Mac that does not page it. */
export function MainTrace({ threadId }: { threadId: string }) {
  const client = useTalosClient()
  const main = useTalos((s) => s.config?.default_thread)
  const available = useFeature(MAIN_TRACE_FEATURE)
  const [open, setOpen] = useState(false)
  const paged = useCurtainListed()
  const agent = useAgentName()
  const phone = useMediaQuery(PHONE_QUERY)
  const traceId = useTraceId(threadId)
  if (paged && client.trace) {
    if (!phone || traceId === undefined) return null
    const entry = (
      <button
        type="button"
        data-testid="overview-curtain"
        className="flex min-h-11 w-full items-center gap-3 rounded-card border border-line bg-surface px-4 py-3 text-left"
      >
        <IconBook width={20} height={20} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0">
          <span className="block font-semibold">{CURTAIN_TITLE}</span>
          <span className="block text-sm text-text-2">{CURTAIN_LINE}</span>
        </span>
      </button>
    )
    return <CurtainSheet threadId={traceId} chatId={threadId} open={open} onOpenChange={setOpen} trigger={entry} />
  }
  if (threadId !== main || available !== 'on') return null
  const trigger = <Button variant="outline">{CURTAIN_TITLE}</Button>
  if (!client.readMainTrace) return null
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent aria-describedby={undefined} side="right" onSwipeClose={() => setOpen(false)}>
        <div className="flex items-center justify-between gap-2">
          <SheetTitle>{agent}’s trace</SheetTitle>
          <SheetClose asChild>
            <Button variant="outline">Close</Button>
          </SheetClose>
        </div>
        {open && <TracePage read={client.readMainTrace} />}
      </SheetContent>
    </Sheet>
  )
}
