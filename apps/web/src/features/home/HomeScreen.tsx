// The Needs-you home (spec 8.2). Tabs, grouped rows, long-press menu, "What did I miss?" chip, "Ask {agent}" FAB.
import type { CardT, ThreadStatusT } from '@talos-app/protocol'
import { LEGACY_TOO_LONG_BODY, PERMISSION_TOO_LONG_BODY } from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import type { NavigateFunction } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { shortAge } from '../../lib/format.ts'
import { detectShell } from '../../lib/native/detect.ts'
import { capacitorPlatform } from '../../lib/native.ts'
import { cn } from '../../ui/cn.ts'
import { IconChat, IconClock, IconMore } from '../../ui/icons.tsx'
import {
  Button,
  Input,
  Sheet,
  SheetContent,
  SheetTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '../../ui/index.ts'
import { searchBoxKeys } from '../../ui/keys.ts'
import { Mascot } from '../../ui/Mascot.tsx'
import { Meander } from '../../ui/Meander.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { useFirstRun } from '../agent-config/firstRun.ts'
import { BugHeaderButton } from '../bugreport/BugButton.tsx'
import { isAltered, killedWord, resultOverdue } from '../cards/logic.ts'
import { NavScope } from '../cards/nav.tsx'
import type { HomeScreenProps } from '../contracts.ts'
import { HealthBanner } from '../health/HealthBanner.tsx'
import { useMacMascotState } from '../health/useMacMascotState.ts'
import { SnoozeUntil } from '../inbox/SnoozeUntil.tsx'
import { offerUndo, UndoStrip } from '../inbox/undo.tsx'
import { readPoint } from '../threads/readSeq.ts'
import { markThreadHandled } from './actions.ts'
import { CardGoneNotice } from './CardGoneNotice.tsx'
import type { HomeRow } from './groups.ts'
import { askWhatDidIMiss, hasMissed } from './missed.ts'
import { rowReason, rowTitle } from './rowWords.ts'
import { SetupCard } from './SetupCard.tsx'
import { loadSnoozed, saveSnoozed } from './snooze.ts'
import { useHomeModel } from './useHomeModel.ts'
import { useRowSnooze } from './useRowSnooze.ts'

const LONG_PRESS_MS = 500

export { loadSnoozed, saveSnoozed }

const CAPS = 'text-xs font-semibold uppercase tracking-[var(--tracking-caps)]'

type Status = { word: string; tone: string }

function rowStatus(row: HomeRow, nowMs: number): Status {
  if (row.kind === 'card') {
    const { card } = row
    // Refused and revised read the same whether the Mac closed the card (done) or an older Mac left it resolved.
    const action = card.resolution?.action
    if ((card.state === 'done' || card.state === 'resolved') && (action === 'kill' || action === 'revise'))
      return { word: action === 'kill' ? killedWord(card) : 'Revised', tone: 'text-text-2' }
    switch (card.state) {
      case 'pending':
        if (isAltered(card)) return { word: "Can't verify", tone: 'text-danger' }
        return { word: 'Needs you', tone: 'rounded-pill bg-accent px-1.5 text-on-accent' }
      case 'resolved':
        if (resultOverdue(card, nowMs)) return { word: 'No result', tone: 'text-accent-text' }
        return { word: 'Working', tone: 'text-accent-text' }
      case 'failed':
        return { word: 'Failed', tone: 'text-danger' }
      case 'expired':
        return { word: 'Expired', tone: 'text-text-2' }
      case 'superseded':
        return { word: 'Replaced', tone: 'text-text-2' }
      default:
        return { word: 'Done', tone: 'text-ok' }
    }
  }
  if (row.kind === 'snoozed') return { word: 'Snoozed', tone: 'text-text-2' }
  const st: ThreadStatusT['state'] | undefined = row.status?.state
  // a thread listed under Needs you says so, whatever its own status reads (a session's wait is not a thread status)
  if (row.reason !== undefined) return { word: 'Needs you', tone: 'rounded-pill bg-accent px-1.5 text-on-accent' }
  if (st === 'working') return { word: 'Working', tone: 'text-accent-text' }
  if (st === 'queued') return { word: 'Queued', tone: 'text-text-2' }
  if (st === 'on_call') return { word: 'On a call', tone: 'text-info' }
  if (st === 'needs_you') return { word: 'Needs you', tone: 'rounded-pill bg-accent px-1.5 text-on-accent' }
  return { word: 'Ready', tone: 'text-ok' }
}

function RowIcon({ row }: { row: HomeRow }) {
  if (row.kind === 'snoozed')
    return (
      <span aria-hidden className="grid size-9 shrink-0 place-items-center text-text-2">
        <IconClock />
      </span>
    )
  const id = row.kind === 'card' ? (row.thread?.id ?? row.card.thread_id) : row.thread.id
  const t = row.thread
  return <ThreadIcon id={id} icon={t?.icon} color={t?.color} size={36} />
}

/** "Good morning" by this device's clock, as the times in threads are. */
function greeting(nowMs: number): string {
  const h = new Date(nowMs).getHours()
  return h < 5 ? 'Good evening' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'
}
function dateLine(nowMs: number): string {
  return new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }).format(nowMs)
}

/**
 * True while first run still has this Home to hand over (to Welcome or the Setup thread): the one-time tip waits, or it is
 * used up on a screen the owner never gets to read. The older flow ends first run a moment before it leaves Home, so a
 * Home that saw it due and then the Setup thread opened (`card`) keeps waiting; the next Home shows the tip.
 */
function useTipWaits(): boolean {
  const due = useFirstRun((s) => s.stage !== null)
  const opened = useFirstRun((s) => s.card)
  const [wasDue, setWasDue] = useState(due)
  if (due && !wasDue) setWasDue(true)
  return due || (wasDue && opened)
}

function FirstChatTip({ chatButton }: { chatButton: string }) {
  const app = detectShell() === 'desktop' ? 'desktop' : capacitorPlatform()
  const key = `talos.firstChatTip.seen.${app}`
  const [visible, setVisible] = useState(() => {
    try {
      return localStorage.getItem(key) === null
    } catch {
      return false
    }
  })
  useEffect(() => {
    if (visible) {
      try {
        localStorage.setItem(key, '1')
      } catch {
        // Storage may be read-only. Got it still closes the tip.
      }
    }
  }, [key, visible])

  if (!visible) return null
  return (
    <aside aria-label="Chat tip" className="incised flex items-center gap-3 rounded-card bg-surface p-4">
      <p className="m-0 flex-1 text-sm">
        Choose <strong>{chatButton}</strong> to start a chat. Try asking “What can you help me with?”
      </p>
      <Button variant="ghost" onClick={() => setVisible(false)}>
        Got it
      </Button>
    </aside>
  )
}

export function HomeScreen(_props: HomeScreenProps) {
  return <NavScope>{(navigate) => <HomeScreenInner navigate={navigate} />}</NavScope>
}

function HomeScreenInner({ navigate }: { navigate: NavigateFunction }) {
  const client = useTalosClient()
  const tipWaits = useTipWaits()
  const { model, now, relayNow, localSnoozed } = useHomeModel()
  const { snoozeEnd, snooze, backAt, backWords, bringBack } = useRowSnooze({ now, relayNow, localSnoozed })
  const catchup = useTalos((s) => s.catchup)
  const config = useTalos((s) => s.config)
  const agent = config?.agent.name ?? 'Talos'
  const defaultThread = config?.default_thread ?? 'general'

  const [tab, setTab] = useState<'needs' | 'next'>('needs')
  const [query, setQuery] = useState('')
  // The open menu's row, and what Mark done reads of its thread: taken as the menu opens, so a message that arrives while
  // it is open stays unread (#2337).
  const [menu, setMenu] = useState<{ row: HomeRow; upTo: number; unread: number } | null>(null)
  const menuFor = menu?.row ?? null
  const openMenu = (row: HomeRow) =>
    setMenu({
      row,
      ...(row.kind === 'thread' ? readPoint(client.store.getState(), row.thread.id) : { upTo: 0, unread: 0 }),
    })

  const q = query.trim().toLowerCase()
  const visible = (rows: HomeRow[]) =>
    q ? rows.filter((r) => `${rowTitle(r)} ${rowReason(r)}`.toLowerCase().includes(q)) : rows

  const missed = hasMissed(catchup)

  const open = (row: HomeRow) => {
    if (row.kind === 'card') navigate(`/card/${row.card.id}`)
    else if (row.kind === 'thread') navigate(`/t/${row.thread.id}`)
    else navigate('/t/inbox')
  }

  const snoozeAndClose = (row: HomeRow, picked: number) => {
    snooze(row, rowTitle(row), picked)
    setMenu(null)
  }
  const markDone = ({ row, upTo, unread }: { row: HomeRow; upTo: number; unread: number }) => {
    if (row.kind === 'thread') markThreadHandled(client, row, { upTo, unread })
    if (row.kind === 'snoozed') {
      void client.updateInbox(row.item.id, { state: 'done' })
      offerUndo(row.item, 'done')
    }
    setMenu(null)
  }

  const allEmpty = model.groups.every((g) => g.rows.length === 0)
  const noMatch = q !== '' && model.groups.every((g) => visible(g.rows).length === 0)
  const searchAll = (
    <div className="flex flex-col items-center gap-2 py-8 text-center" data-testid="home-no-match">
      <p className="m-0 max-w-full text-text-2 [overflow-wrap:anywhere]">Nothing here matches “{query.trim()}”.</p>
      <a
        href={`/search?q=${encodeURIComponent(query.trim())}`}
        className="inline-flex min-h-11 items-center text-accent-text underline"
        onClick={(e) => {
          e.preventDefault()
          navigate(`/search?q=${encodeURIComponent(query.trim())}`)
        }}
      >
        Search all messages
      </a>
    </div>
  )

  // a snoozed thread that is still working sits in Up next, and the mascot still works with it
  const working =
    model.groups.some((g) => g.id === 'working' && g.rows.length > 0) ||
    model.upNext.some((r) => r.kind === 'thread' && r.status?.state === 'working')
  const mood = useMacMascotState(working)

  const list = (rows: HomeRow[], back?: (row: HomeRow) => string | undefined) => (
    <ul className="incised m-0 list-none divide-y divide-line overflow-hidden rounded-card bg-surface p-1">
      {rows.map((r) => (
        <HomeRowView
          key={r.id}
          row={r}
          nowMs={now}
          back={back?.(r)}
          onOpen={() => open(r)}
          onMenu={() => openMenu(r)}
        />
      ))}
    </ul>
  )

  return (
    <section aria-label="Needs you" className="mx-auto flex w-full max-w-3xl flex-col pb-28">
      <div className="top-band">
        <header className="flex items-center gap-4 px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-3">
          {allEmpty ? null : <Mascot state={mood} size={56} name={agent} />}
          <div className="min-w-0 flex-1">
            <h1 className="m-0 font-display text-xl font-semibold leading-tight sm:text-2xl">{greeting(now)}</h1>
            <p className="m-0 text-sm text-text-2">{dateLine(now)}</p>
          </div>
          <BugHeaderButton />
        </header>
        <Meander />
      </div>
      <HealthBanner />
      <CardGoneNotice />

      <div className="flex flex-col gap-3 px-4 pt-4">
        {tipWaits ? null : <FirstChatTip chatButton={allEmpty ? `Talk to ${agent}` : `Ask ${agent}`} />}
        <SetupCard onSettings={() => navigate('/settings/notifications')} />
        <div className="flex items-center gap-2">
          <Input
            type="search"
            aria-label="Search"
            placeholder="Search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={searchBoxKeys({ value: query, onClear: () => setQuery('') })}
          />
          {missed ? (
            <Button
              variant="outline"
              className="shrink-0"
              onClick={() => askWhatDidIMiss(client, navigate, defaultThread)}
            >
              What did I miss?
            </Button>
          ) : null}
        </div>

        <UndoStrip floating />

        <Tabs value={tab} onValueChange={(v) => setTab(v as 'needs' | 'next')}>
          <TabsList aria-label="Home" className="flex w-full">
            <TabsTrigger value="needs">Needs you ({model.needsYouCount})</TabsTrigger>
            <TabsTrigger value="next">Up next ({model.upNext.length})</TabsTrigger>
          </TabsList>

          <TabsContent value="needs">
            {noMatch ? (
              searchAll
            ) : allEmpty ? (
              <div
                className="incised mt-5 flex flex-col items-center gap-3.5 rounded-card bg-surface px-6 py-8 text-center"
                data-testid="home-empty"
              >
                <Mascot state={mood === 'working' ? 'pleased' : mood} size={104} name={agent} />
                <p className="m-0 font-display text-xl font-semibold text-text">Nothing needs you right now.</p>
                <p className="m-0 max-w-[34ch] text-sm text-text-2">
                  When {agent} needs a yes, a look or an answer, it lands here first.
                </p>
                <Button onClick={() => navigate(`/t/${defaultThread}`)}>Talk to {agent}</Button>
              </div>
            ) : (
              model.groups.map((g) => {
                const rows = visible(g.rows)
                if (rows.length === 0) return null
                return (
                  <section key={g.id} aria-labelledby={`home-${g.id}`} data-group={g.id} className="mt-6">
                    <h2
                      id={`home-${g.id}`}
                      className="m-0 mb-2 flex items-baseline gap-2 font-display text-lg font-semibold text-text"
                    >
                      {g.title}{' '}
                      <span
                        data-testid={`count-${g.id}`}
                        className="rounded-pill bg-surface-2 px-2 font-sans text-xs font-semibold leading-5 text-text-2"
                      >
                        {g.rows.length}
                      </span>
                    </h2>
                    {list(rows)}
                  </section>
                )
              })
            )}
          </TabsContent>

          <TabsContent value="next">
            {visible(model.upNext).length === 0 && q !== '' ? (
              searchAll
            ) : visible(model.upNext).length === 0 ? (
              <div className="flex flex-col items-center gap-3 py-10 text-center">
                <Mascot state="pleased" size={88} name={agent} decorative />
                <p className="m-0 text-text-2">Nothing is up next.</p>
              </div>
            ) : (
              <div className="mt-4">{list(visible(model.upNext), backWords)}</div>
            )}
          </TabsContent>
        </Tabs>
      </div>

      <Sheet open={menu !== null} onOpenChange={(o) => !o && setMenu(null)}>
        {menu && menuFor ? (
          <SheetContent aria-describedby={undefined} className="space-y-1">
            <SheetTitle className="truncate text-sm text-text-2">Actions for {rowTitle(menuFor)}</SheetTitle>
            {menuFor.kind === 'snoozed' || backAt(menuFor) !== undefined ? (
              <Button
                variant="outline"
                className="w-full"
                onClick={() => {
                  bringBack(menuFor)
                  setMenu(null)
                }}
              >
                Bring back now
              </Button>
            ) : null}
            {snoozeEnd(menuFor, now) !== null ? (
              <SnoozeUntil
                key={menuFor.id}
                className="w-full"
                onPick={(until) => snoozeAndClose(menuFor, until)}
                inbox={menuFor.kind === 'snoozed'}
                // the card's own latest moment: what it gets when asked to stay away for good
                backBy={
                  menuFor.kind === 'card' ? (snoozeEnd(menuFor, now, Number.POSITIVE_INFINITY) ?? undefined) : undefined
                }
              />
            ) : null}
            {menuFor.kind === 'snoozed' || (menuFor.kind === 'thread' && !menuFor.mainWait) ? (
              <Button variant="outline" className="w-full" onClick={() => markDone(menu)}>
                Mark done
              </Button>
            ) : null}
            <Button variant="ghost" className="w-full" onClick={() => setMenu(null)}>
              Close
            </Button>
          </SheetContent>
        ) : null}
      </Sheet>

      {allEmpty ? null : (
        <Button
          className="fixed right-4 bottom-[calc(5.75rem+env(safe-area-inset-bottom))] z-10 min-h-12 rounded-pill pr-5 pl-4 shadow-[0_0_0_3px_var(--bg)] md:right-[max(1.5rem,calc((100vw-var(--sidebar-w)-760px)/2+1rem))] md:bottom-6"
          onClick={() => navigate(`/t/${defaultThread}`)}
        >
          <IconChat width={20} height={20} />
          Ask {agent}
        </Button>
      )}
    </section>
  )
}

function HomeRowView({
  row,
  nowMs,
  back,
  onOpen,
  onMenu,
}: {
  row: HomeRow
  nowMs: number
  /** When a snoozed row comes back, in words; it takes the place of the row's age. */
  back: string | undefined
  onOpen: () => void
  onMenu: () => void
}) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fired = useRef(false)
  const status = rowStatus(row, nowMs)
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }
  return (
    <li className="flex min-h-16 items-center">
      <button
        type="button"
        data-row-id={row.id}
        className={cn(
          'flex min-h-[4.25rem] min-w-0 flex-1 items-center gap-3 py-2 pl-3 text-left select-none transition-colors duration-[var(--dur-1)] ease-talos hover:bg-surface-2',
        )}
        onPointerDown={() => {
          fired.current = false
          cancel()
          timer.current = setTimeout(() => {
            fired.current = true
            onMenu()
          }, LONG_PRESS_MS)
        }}
        onPointerUp={cancel}
        onPointerLeave={cancel}
        onPointerCancel={cancel}
        onContextMenu={(e) => {
          e.preventDefault()
          onMenu()
        }}
        onClick={() => {
          if (fired.current) {
            fired.current = false
            return
          }
          onOpen()
        }}
      >
        <RowIcon row={row} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-text">{rowTitle(row)}</span>
          <span
            className={cn(
              'block text-sm text-text-2',
              // a wait's cause ("... · sign in") comes last in the thread screen's words: two lines keep it on a phone
              row.kind === 'thread' && row.reason !== undefined ? 'line-clamp-2' : 'truncate',
            )}
          >
            {rowReason(row)}
          </span>
          {back ? <span className="block text-sm text-text-2">{back}</span> : null}
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1">
          <span className={cn(CAPS, status.tone)}>{status.word}</span>
          {back ? null : <span className="font-mono text-xs tabular-nums text-text-2">{shortAge(row.at, nowMs)}</span>}
        </span>
      </button>
      <Button variant="ghost" aria-label={`More actions for ${rowTitle(row)}`} onClick={onMenu} className="text-text-2">
        <IconMore />
      </Button>
    </li>
  )
}
