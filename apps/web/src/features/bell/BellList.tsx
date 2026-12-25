// The popup's contents, the same on a computer and a phone. Every number here comes from `useBell`.
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { shortAge } from '../../lib/format.ts'
import { noteOpen } from '../../lib/threadOpens.ts'
import { cn } from '../../ui/cn.ts'
import { IconMore } from '../../ui/icons.tsx'
import { Button, Popover, PopoverContent, PopoverTrigger } from '../../ui/index.ts'
import { awaitsOwner } from '../cards/logic.ts'
import { revealHidden } from '../cards/util.ts'
import { markThreadHandled } from '../home/actions.ts'
import { cardSnoozeEnd, SNOOZE_MS, setSnooze } from '../home/snooze.ts'
import { backWordsAt, bringRowBack } from '../home/useRowSnooze.ts'
import { SnoozeUntil } from '../inbox/SnoozeUntil.tsx'
import { untilWords } from '../inbox/snoozeTimes.ts'
import { MarkAllRead } from '../threads/MarkAllRead.tsx'
import { readPoint } from '../threads/readSeq.ts'
import type { BellLine, SnoozedLine } from './lines.ts'
import { noteThreadOpened } from './opened.ts'
import { type Ghost, markOpened, setBellOpen, useBellStore } from './store.ts'
import { useBell } from './useBell.ts'

const HEAD = 'm-0 px-3 pt-2.5 pb-1 text-xs font-semibold text-text-2'

export function BellList() {
  const client = useTalosClient()
  const navigate = useNavigate()
  const { lines, notices, snoozed, news, now, fresh } = useBell()
  const ghosts = useBellStore((s) => s.ghosts)
  const cards = useTalos((s) => s.cards)
  const timeZone = useTalos((s) => s.config?.timezone ?? 'UTC')
  const offset = useTalos((s) => s.clockOffset ?? 0)
  const [showSnoozed, setShowSnoozed] = useState(false)
  const [markFailed, setMarkFailed] = useState(false)
  // the button that replaces the one just used gets the focus: Undo after an action, the line's menu after Undo
  const root = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const focusNext = useRef<string | null>(null)
  // the order lines were first drawn in while this popup is open: a later one goes to the end, so none moves under a finger
  const order = useRef<string[]>([])
  useEffect(() => {
    if (focusNext.current === null) return
    const next = [...(root.current?.querySelectorAll<HTMLElement>('[data-bell-focus]') ?? [])].find(
      (el) => el.dataset.bellFocus === focusNext.current,
    )
    // a target this render did not draw is forgotten, so a later one cannot take the focus
    focusNext.current = null
    ;(next ?? heading.current)?.focus()
  })

  // a new wait of a thread marked done: its line is back, so the old mark is sent now and the Undo row goes
  useEffect(() => {
    const listed = new Set(lines.map((l) => l.key))
    const { ghosts: all } = useBellStore.getState()
    const over = all.filter((g) => g.kind === 'done' && listed.has(g.line.key))
    if (over.length === 0) return
    useBellStore.setState({ ghosts: all.filter((g) => !over.includes(g)) })
    for (const g of over) {
      // if the row's Undo took the focus with it (now on the page or the popup's frame), the line's menu gets it
      if (document.activeElement?.contains(root.current)) focusNext.current = `more:${g.line.key}`
      if (g.line.row?.kind === 'thread') markThreadHandled(client, g.line.row, g.read)
    }
  }, [lines, client])

  // The Undo window ends when the popup closes, and also when the page is hidden or left: the app may be ended there with
  // no close. What was marked done is sent then, and leaves the store first, so it is sent once.
  useEffect(() => {
    const send = () => {
      const { ghosts: all } = useBellStore.getState()
      const done = all.filter((g) => g.kind === 'done')
      if (done.length === 0) return
      useBellStore.setState({ ghosts: all.filter((g) => g.kind !== 'done') })
      for (const g of done) if (g.line.row?.kind === 'thread') markThreadHandled(client, g.line.row, g.read)
    }
    const onHidden = () => {
      if (document.visibilityState === 'hidden') send()
    }
    window.addEventListener('pagehide', send)
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      window.removeEventListener('pagehide', send)
      document.removeEventListener('visibilitychange', onHidden)
      send()
      useBellStore.setState({ ghosts: [] })
    }
  }, [client])

  const open = (to: string) => {
    setBellOpen(null)
    noteOpen(to) // also when its card is the address already, and folded away
    navigate(to)
  }
  const go = (line: BellLine) => {
    if (line.kind === 'failed') markOpened(line.key.slice('card:'.length))
    open(line.to)
  }
  const ghost = (line: BellLine, kind: Ghost['kind'], until?: number) => {
    focusNext.current = `undo:${line.key}`
    // taken at the tap: the mark is sent later, and what arrives in between stays unread (#2337)
    const read =
      kind === 'done' && line.row?.kind === 'thread'
        ? readPoint(client.store.getState(), line.row.thread.id)
        : undefined
    useBellStore.setState((s) => ({
      ghosts: [
        ...s.ghosts.filter((g) => g.line.key !== line.key),
        { line, kind, ...(read === undefined ? {} : { read }), ...(until === undefined ? {} : { until }) },
      ],
    }))
  }
  // As on Home: a card can be snoozed only while it still waits on the owner, and never past its end. Null when it can't be.
  const snoozeEnd = (line: BellLine, at: number, picked = at + SNOOZE_MS): number | null => {
    if (line.row?.kind !== 'card') return line.row === undefined ? null : picked
    const card = cards.find((c) => c.id === line.row?.id)
    return card !== undefined && awaitsOwner(card, at + offset) ? cardSnoozeEnd(card, at, at + offset, picked) : null
  }
  const snooze = (line: BellLine, picked: number) => {
    if (!line.row) return
    const at = Date.now()
    // read at the tap: a card can be decided, or run out, while its menu is open
    const until = snoozeEnd(line, at, picked)
    if (until === null) return
    ghost(line, 'snoozed', until)
    setSnooze(line.row.id, until, line.row.kind === 'thread' ? (line.row.wait ?? '') : undefined)
  }
  const undo = (g: Ghost) => {
    focusNext.current = `more:${g.line.key}`
    useBellStore.setState((s) => ({ ghosts: s.ghosts.filter((x) => x !== g) }))
    if (g.kind !== 'snoozed' || !g.line.row) return
    setSnooze(g.line.row.id, undefined)
  }
  const bringBack = (line: SnoozedLine) => {
    // back in the list, its own menu gets the focus; an inbox item is no line here, so the heading does
    focusNext.current = `more:${line.key}`
    useBellStore.setState((s) => ({ ghosts: s.ghosts.filter((g) => g.line.key !== line.key) }))
    bringRowBack(client, line.row)
  }
  // a snoozed line that is a line again (its time ran out, or it was un-snoozed elsewhere) is drawn and counted as one
  const back = new Set(lines.map((l) => l.key))
  // while the snoozed list is open it holds what was just snoozed too, with its own way back: no line stands there twice
  const held = ghosts.filter((g) => !back.has(g.line.key) && !(showSnoozed && g.kind === 'snoozed'))
  const ghostKeys = new Set(held.map((g) => g.line.key))
  const drawn: { line: BellLine; ghost?: Ghost }[] = lines
    .filter((l) => !ghostKeys.has(l.key))
    .map((line) => ({ line }))
  drawn.push(...held.map((g) => ({ line: g.line, ghost: g })))
  for (const { line } of drawn) if (!order.current.includes(line.key)) order.current.push(line.key)
  drawn.sort((a, b) => order.current.indexOf(a.line.key) - order.current.indexOf(b.line.key))

  const markNotices = (ok: boolean) => {
    setMarkFailed(!ok)
    if (!ok) return
    for (const l of notices) {
      if (l.kind === 'failed') markOpened(l.key.slice('card:'.length))
      else noteThreadOpened(client, l.threadId)
    }
    if (news.some((n) => n.threadId === 'inbox')) noteThreadOpened(client, 'inbox')
  }

  const row = (line: BellLine, g?: Ghost, held?: SnoozedLine) => {
    const red = line.kind === 'unverified' || line.kind === 'failed'
    return (
      <li
        key={line.key}
        className="flex items-start"
        {...(g || held || notices.includes(line) ? {} : { 'data-bell-line': line.kind })}
      >
        <button
          type="button"
          disabled={g !== undefined}
          onClick={() => go(line)}
          className="min-h-11 min-w-0 flex-1 px-3 py-2 text-left hover:bg-surface-2 disabled:opacity-60"
        >
          <span className="line-clamp-2 text-sm font-medium [overflow-wrap:anywhere]">{line.title}</span>
          {line.fact ? (
            <span
              className={cn(
                'text-sm [overflow-wrap:anywhere]',
                line.whole ? 'block' : 'line-clamp-2',
                red ? 'text-danger' : 'text-text',
              )}
            >
              {line.fact}
            </span>
          ) : null}
          <span className="block truncate text-xs text-text-2">
            {g
              ? g.kind === 'done'
                ? 'Marked done'
                : g.until === undefined
                  ? 'Snoozed'
                  : `Snoozed until ${untilWords(g.until, now, timeZone)}`
              : held
                ? held.back === undefined
                  ? line.threadName
                  : backWordsAt(held.back, now, timeZone)
                : [line.title.startsWith(line.threadName) ? '' : line.threadName, shortAge(line.at, now)]
                    .filter(Boolean)
                    .join(' · ')}
          </span>
        </button>
        {g ? (
          <Button
            variant="ghost"
            aria-label={`Undo for ${line.title}`}
            data-bell-focus={`undo:${line.key}`}
            onClick={() => undo(g)}
          >
            Undo
          </Button>
        ) : held ? (
          <Button variant="ghost" aria-label={`Bring back now: ${line.title}`} onClick={() => bringBack(held)}>
            Bring back now
          </Button>
        ) : line.row ? (
          <LineMenu
            title={line.title}
            focusKey={`more:${line.key}`}
            onSnooze={snoozeEnd(line, now) !== null ? (until) => snooze(line, until) : undefined}
            // the card's own latest moment: what it gets when asked to stay away for good
            backBy={
              line.row.kind === 'card' ? (snoozeEnd(line, now, Number.POSITIVE_INFINITY) ?? undefined) : undefined
            }
            // a session's own wait (sign-in, limit) has no mark to clear
            onDone={
              line.row.kind === 'thread' && line.row.status?.state === 'needs_you' && !line.row.mainWait
                ? () => ghost(line, 'done')
                : undefined
            }
          />
        ) : null}
      </li>
    )
  }

  return (
    <div ref={root} className="flex max-h-[inherit] flex-col">
      <h2 ref={heading} tabIndex={-1} className="sr-only">
        Notifications
      </h2>
      <div className="min-h-0 overflow-y-auto overscroll-contain">
        {drawn.length === 0 && !fresh ? <p className="m-0 px-3 py-4 text-sm text-text-2">Nothing new.</p> : null}
        {drawn.length > 0 ? (
          <section aria-label="Needs you">
            <h3 className={HEAD}>Needs you</h3>
            <ul className="m-0 list-none divide-y divide-line p-0">{drawn.map((d) => row(d.line, d.ghost))}</ul>
          </section>
        ) : null}
        {fresh ? (
          <section aria-label="New" className={drawn.length > 0 ? 'border-t border-line' : undefined}>
            <h3 className={HEAD}>New</h3>
            <ul className="m-0 list-none divide-y divide-line p-0">
              {notices.map((l) => row(l))}
              {news.map((n) => (
                <li key={n.threadId}>
                  <button
                    type="button"
                    data-bell-news={n.threadId}
                    onClick={() => open(`/t/${n.threadId}`)}
                    className="min-h-11 w-full px-3 py-2 text-left hover:bg-surface-2"
                  >
                    <span className="flex items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">{revealHidden(n.name)}</span>
                      <span className="shrink-0 text-xs text-text-2">{shortAge(n.at, now)}</span>
                    </span>
                    <span className="line-clamp-2 text-sm text-text-2 [overflow-wrap:anywhere]">
                      {revealHidden(n.text)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {snoozed.length > 0 ? (
          <div className="border-t border-line">
            <button
              type="button"
              aria-expanded={showSnoozed}
              onClick={() => setShowSnoozed((v) => !v)}
              className="min-h-11 w-full px-3 text-left text-sm text-text-2 hover:bg-surface-2"
            >
              Snoozed ({snoozed.length})
            </button>
            {showSnoozed ? (
              <ul className="m-0 list-none divide-y divide-line p-0">{snoozed.map((l) => row(l, undefined, l))}</ul>
            ) : null}
          </div>
        ) : null}
      </div>
      {fresh ? (
        <div className="border-t border-line">
          {markFailed ? (
            <p role="status" className="m-0 px-3 pt-2 text-sm text-text-2">
              Not connected, so nothing was marked read.
            </p>
          ) : null}
          <MarkAllRead ids={news.map((n) => n.threadId)} onResult={markNotices} />
        </div>
      ) : null}
    </div>
  )
}

function LineMenu({
  title,
  focusKey,
  onSnooze,
  backBy,
  onDone,
}: {
  title: string
  focusKey: string
  onSnooze: ((until: number) => void) | undefined
  backBy: number | undefined
  onDone: (() => void) | undefined
}) {
  const [open, setOpen] = useState(false)
  // Snooze was tapped: the choices take the menu's place
  const [choosing, setChoosing] = useState(false)
  const show = (next: boolean) => {
    setOpen(next)
    setChoosing(false)
  }
  if (!onSnooze && !onDone) return null
  const item = (label: string, run: () => void) => (
    <Button variant="ghost" className="w-full justify-start" onClick={run}>
      {label}
    </Button>
  )
  return (
    <Popover open={open} onOpenChange={show}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          aria-label={`More actions for ${title}`}
          data-bell-focus={focusKey}
          className="text-text-2"
        >
          <IconMore />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className={cn(
          'max-h-(--radix-popover-content-available-height) overflow-y-auto p-1',
          choosing ? 'w-72' : 'w-40',
        )}
      >
        {choosing && onSnooze ? (
          <SnoozeUntil
            opened
            bare
            backBy={backBy}
            onPick={(until) => {
              show(false)
              onSnooze(until)
            }}
          />
        ) : (
          <>
            {onSnooze ? item('Snooze', () => setChoosing(true)) : null}
            {onDone
              ? item('Mark done', () => {
                  show(false)
                  onDone()
                })
              : null}
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}
