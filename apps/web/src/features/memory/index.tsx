// `/memory`: what the agent remembers, as notes the owner can open. A list in groups (People, Projects, Decisions, Days) with the
// note beside it on a computer, one at a time on a phone; the same notes as a graph; a search on top. Which note, group and view
// are open is in the URL (`?r=<folder>&n=<note>`, `?g=<group>`, `?v=graph`), so Back works. Nothing is kept on this device.
import {
  MEMORY_FEATURE,
  MEMORY_NOTE_GROUPS,
  type MemoryHitT,
  type MemoryNoteGroup,
  nyxOpenUrl,
} from '@talos-app/protocol'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Navigate, useLocation, useNavigate, useSearchParams } from 'react-router'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { useHostWords } from '../../lib/hostWords.ts'
import { getShell } from '../../lib/native/shell.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { cn } from '../../ui/cn.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { IconBack, IconChevron, IconFile, IconSearch, IconThreads } from '../../ui/icons.tsx'
import { Button, Input } from '../../ui/index.ts'
import { searchBoxKeys } from '../../ui/keys.ts'
import { lazyPage } from '../../ui/lazyPanel.tsx'
import { Link } from '../../ui/link.tsx'
import { PotteryFrieze } from '../../ui/Meander.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { useStartSetup } from '../agent-config/SetupAgent.tsx'
import type { NoProps } from '../contracts.ts'
import { useFeaturesKnown } from '../files/threadFilesLink.ts'
import { usePhonePanel } from '../phone/phoneStore.ts'
import { HitRow } from '../search/HitRow.tsx'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { errorWords, MEMORY_TEXT } from './memoryText.ts'
import { NoteView } from './NoteView.tsx'
import { linkNames, type Note, type Notes, notesOf, plainSnippet } from './notes.ts'

const NoteGraph = lazyPage(
  async () => (await import('./NoteGraph.tsx')).default,
  <div className="late flex min-h-0 flex-1 flex-col">
    <Say>{MEMORY_TEXT.loading}</Say>
  </div>,
)

/** How many notes of a group the list shows before the owner opens the group. */
const FIRST: Record<MemoryNoteGroup, number> = { people: 3, projects: 3, decisions: 2, days: 2, other: 2 }
/** The list and the note side by side need this much beside the sidebar. */
const WIDE_QUERY = '(min-width: 860px)'

type Loaded = { notes: Notes } | { error: string } | 'old' | null

/** How often a visible page asks the Mac whether the notes changed; the answer is a few lines while they did not. */
const CHECK_MS = 15_000

type Seen = { data: Loaded; rev: number }
/** A Mac that sends no stamp can only be asked for everything, so it is asked this rarely. */
const FULL_CHECK_MS = 60_000

/** Every note's name, group and links: asked when the screen opens (or the Mac comes back), and again when the page comes to the front and every 15 seconds while it shows. */
export function useNotes(): [Loaded, () => void, number] {
  const mem = useTalosClient().memory
  const on = useFeature(MEMORY_FEATURE) === 'on'
  const [seen, setSeen] = useState<Seen>({ data: null, rev: 0 })
  const [turn, setTurn] = useState(0)
  const stamp = useRef<string | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `turn` asks again
  useEffect(() => {
    if (!on || !mem?.graph) return
    const graph = mem.graph.bind(mem)
    let live = true
    let busy = false
    stamp.current = null
    let at = Date.now()
    const ask = (quiet: boolean) => {
      if (busy) return
      busy = true
      at = Date.now()
      graph(quiet ? (stamp.current ?? undefined) : undefined).then(
        (g) => {
          busy = false
          if (!live || g.same) return
          const notes = notesOf(g)
          stamp.current = g.stamp ?? null
          setSeen((x) => ({ data: notes ? { notes } : 'old', rev: x.rev + 1 }))
        },
        (e) => {
          busy = false
          const code = e instanceof TalosClientError ? e.code : ''
          if (code === 'bad_frame' || code === 'memory_off') stamp.current = null
          // a refresh that fails keeps the page, unless the Mac says the notes are off
          if (live && (!quiet || code === 'memory_off')) setSeen((x) => ({ data: { error: code }, rev: x.rev + 1 }))
        },
      )
    }
    ask(false)
    const recheck = () =>
      document.visibilityState === 'visible' && (stamp.current || Date.now() - at >= FULL_CHECK_MS) && ask(true)
    const timer = setInterval(recheck, CHECK_MS)
    document.addEventListener('visibilitychange', recheck)
    return () => {
      live = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', recheck)
    }
  }, [mem, on, turn])
  const again = useCallback(() => {
    setSeen((x) => ({ data: null, rev: x.rev + 1 }))
    setTurn((n) => n + 1)
  }, [])
  return [seen.data, again, seen.rev]
}

function useNoteSearch(q: string, rev: number) {
  const mem = useTalosClient().memory
  const { offline } = useHostWords()
  const [found, setFound] = useState<{ hits: MemoryHitT[]; reading: boolean } | { error: string } | null>(null)
  const term = q.trim()
  const last = useRef(term)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `rev` asks again
  useEffect(() => {
    // fresh notes ask again without clearing what is shown; a new term clears it
    if (last.current !== term) setFound(null)
    last.current = term
    if (!mem || term === '') return
    let live = true
    const t = setTimeout(() => {
      mem.search(term, [], null, 30).then(
        (r) => live && setFound({ hits: r.hits, reading: r.index !== 'ready' }),
        (e) =>
          live &&
          setFound(
            e instanceof TalosClientError && e.code === 'bad_query'
              ? { hits: [], reading: false }
              : { error: errorWords(e instanceof TalosClientError ? e.code : undefined, offline) },
          ),
      )
    }, 250)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [mem, term, offline, rev])
  return found
}

export function MemoryScreen(_props: NoProps) {
  // `?af=<thread>` was a thread's folder when it sat under Memory: it is Thread files now (features/files/ThreadFiles.tsx)
  const [sp] = useSearchParams()
  const af = sp.get('af')
  if (af) return <Navigate to={`/files?t=${encodeURIComponent(af)}`} replace />
  return <Memory />
}

function Memory() {
  const phone = useMediaQuery(PHONE_QUERY)
  const wide = useMediaQuery(WIDE_QUERY)
  const feature = useFeature(MEMORY_FEATURE)
  const known = useFeaturesKnown()
  const words = useHostWords()
  const navigate = useNavigate()
  const inside = (useLocation().state as { inMemory?: boolean } | null)?.inMemory === true
  const [sp] = useSearchParams()
  const [data, again, rev] = useNotes()
  const [q, setQ] = useState('')
  const found = useNoteSearch(q, rev)

  const root = sp.get('r')
  const path = sp.get('n')
  const graph = sp.get('v') === 'graph'
  const group = MEMORY_NOTE_GROUPS.find((g) => g === sp.get('g')) ?? null
  const notes = data !== null && typeof data === 'object' && 'notes' in data ? data.notes : null
  const chosen = useMemo(() => notes?.all.find((n) => n.root === root && n.path === path) ?? null, [notes, root, path])
  // the open note, once the list has had it: when it leaves the list (made private, deleted) it is loaded again
  const listed = useRef<string | null>(null)
  useEffect(() => {
    if (chosen) listed.current = `${chosen.root}/${chosen.path}`
  }, [chosen])

  const go = useCallback(
    (
      to: { note?: { root: string; path: string } | null; graph?: boolean; group?: MemoryNoteGroup | null },
      replace = false,
    ) => {
      const p = new URLSearchParams()
      if (to.graph) p.set('v', 'graph')
      if (to.group) p.set('g', to.group)
      if (to.note) {
        p.set('r', to.note.root)
        p.set('n', to.note.path)
      }
      const search = p.toString()
      void navigate({ pathname: '/memory', search: search && `?${search}` }, { replace, state: { inMemory: true } })
    },
    [navigate],
  )
  const openNote = useCallback(
    (r: string, n: string) => {
      setQ('')
      go({ note: { root: r, path: n }, group: wide ? group : null })
    },
    [go, wide, group],
  )
  const choose = useCallback((n: Note | null) => go({ note: n, graph: true }, true), [go])

  // on a phone a note, and a group opened whole, are screens of their own with a way back
  const single = !wide && !graph && q.trim() === '' && Boolean((root && path) || group)
  const back = () => (inside ? void navigate(-1) : go({}, true))

  const offline = feature === 'needs_mac' || (notes === null && data !== null && errorIs(data, 'mac_offline'))
  let body: ReactNode
  if (feature === 'off' && known) body = <Say>{MEMORY_TEXT.update}</Say>
  else if (data === 'old') body = <Say>{MEMORY_TEXT.update}</Say>
  else if (offline && !(notes && root && path && !graph && !q.trim())) body = <Say>{words.offline}</Say>
  else if (data === null) body = <Say>{MEMORY_TEXT.loading}</Say>
  else if ('error' in data)
    body = (
      <Say>
        {errorWords(data.error, words.offline)}
        {data.error === 'memory_off' ? (
          <Link to="/settings/memory-folders" className="inline-flex min-h-11 items-center text-accent-text underline">
            {MEMORY_TEXT.turnOn}
          </Link>
        ) : (
          <Button variant="outline" onClick={again}>
            {MEMORY_TEXT.again}
          </Button>
        )}
      </Say>
    )
  else if (q.trim() !== '')
    body = (
      <ScrollRegion label={MEMORY_TEXT.search} className="min-h-0 flex-1 overflow-y-auto">
        <Found found={found} notes={data.notes} onOpen={openNote} />
      </ScrollRegion>
    )
  else if (data.notes.all.length === 0) body = <DayOne />
  else if (graph)
    body = (
      <NoteGraph
        notes={data.notes}
        chosen={chosen}
        phone={!wide}
        onChoose={choose}
        onOpen={(n) => openNote(n.root, n.path)}
      />
    )
  else {
    const note = root && path && (
      <NoteView
        key={`${root}/${path}${!chosen && listed.current === `${root}/${path}` ? '!' : ''}`}
        rootId={root}
        path={path}
        notes={data.notes}
        onOpen={openNote}
      />
    )
    const list = (
      <Groups
        notes={data.notes}
        open={group}
        only={!wide && group !== null}
        chosen={chosen}
        wide={wide}
        onGroup={(g) => go({ group: g, note: wide && root && path ? { root, path } : null }, wide)}
        onOpen={openNote}
      />
    )
    body = wide ? (
      <div className="flex min-h-0 flex-1">
        <ScrollRegion
          label={MEMORY_TEXT.list}
          className="w-[262px] shrink-0 overflow-y-auto border-r border-line/60 xl:w-80"
        >
          {list}
        </ScrollRegion>
        <ScrollRegion key={path} label={chosen?.name ?? MEMORY_TEXT.title} className="min-w-0 flex-1 overflow-y-auto">
          {note || <p className="m-0 p-5 text-text-2">{MEMORY_TEXT.pick}</p>}
        </ScrollRegion>
      </div>
    ) : (
      <ScrollRegion key={`${group}${path}`} label={MEMORY_TEXT.title} className="min-h-0 flex-1 overflow-y-auto">
        {note || list}
      </ScrollRegion>
    )
  }

  const tools = notes !== null && notes.all.length > 0 && !single && (
    <div className={phone ? 'flex flex-wrap gap-2 border-b border-line/60 p-3' : 'mt-3 flex gap-3'}>
      <div className="relative min-w-40 flex-1">
        <IconSearch
          className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-text-2"
          width={18}
          height={18}
        />
        <Input
          type="search"
          className="pl-[2.375rem]"
          placeholder={MEMORY_TEXT.search}
          aria-label={MEMORY_TEXT.search}
          data-testid="memory-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={searchBoxKeys({ value: q, onClear: () => setQ('') })}
        />
      </div>
      <ViewSwitch
        graph={graph}
        onPick={(g) => {
          setQ('')
          go({ graph: g, note: g || wide ? chosen : null }, true)
        }}
      />
    </div>
  )

  return (
    <section className="flex h-full min-h-0 flex-col" data-testid="memory-screen">
      {phone ? (
        <PhoneTop back={single ? back : null} />
      ) : (
        <header className="border-b border-line/60 px-4 pt-4 pb-3">
          <div className="flex flex-wrap items-baseline gap-x-3">
            <h1 className="m-0 font-display text-2xl font-semibold">{MEMORY_TEXT.title}</h1>
            {notes !== null && notes.total > 0 && (
              <span className="text-sm text-text-2">
                {MEMORY_TEXT.count(notes.total, getShell() !== null ? 'this Mac' : words.computer)}
              </span>
            )}
          </div>
          {single && (
            <button
              type="button"
              className="mt-1 inline-flex min-h-11 items-center gap-1 text-sm text-accent-text"
              onClick={back}
            >
              <IconBack width={18} height={18} aria-hidden="true" />
              {MEMORY_TEXT.back}
            </button>
          )}
          {tools}
        </header>
      )}
      {phone && tools}
      {body}
      {!graph && !single && <NyxRow />}
    </section>
  )
}

const errorIs = (d: Loaded, code: string) => typeof d === 'object' && d !== null && 'error' in d && d.error === code

function Say({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="flex min-h-0 flex-1 flex-col items-start gap-2 p-4 text-text-2">
      {children}
    </div>
  )
}

function PhoneTop({ back }: { back: (() => void) | null }) {
  const setPanel = usePhonePanel((s) => s.set)
  const cls = 'grid size-11 shrink-0 place-items-center rounded-pill hover:bg-chrome-hover'
  return (
    <header className="kb-hide-short frieze flex h-[calc(3.25rem+env(safe-area-inset-top))] shrink-0 items-center px-1 pt-[env(safe-area-inset-top)]">
      {back ? (
        <button type="button" aria-label={MEMORY_TEXT.back} className={cls} onClick={back}>
          <IconBack />
        </button>
      ) : (
        <button
          type="button"
          aria-label="Open menu"
          aria-haspopup="dialog"
          data-phone-opener="menu"
          className={cls}
          onClick={() => setPanel('menu')}
        >
          <IconThreads />
        </button>
      )}
      <h1 className="m-0 min-w-0 flex-1 truncate font-display text-lg font-semibold">{MEMORY_TEXT.title}</h1>
    </header>
  )
}

function ViewSwitch({ graph, onPick }: { graph: boolean; onPick: (graph: boolean) => void }) {
  return (
    <fieldset aria-label={MEMORY_TEXT.view} className="m-0 flex shrink-0 rounded-button border border-line p-0.5">
      {[false, true].map((g) => (
        <button
          key={String(g)}
          type="button"
          aria-pressed={g === graph}
          onClick={() => onPick(g)}
          className={cn(
            'relative min-h-10 rounded-[8px] px-4 text-base',
            "after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']",
            g === graph ? 'bg-surface-2 font-semibold text-text' : 'text-text-2 hover:text-text',
          )}
        >
          {g ? MEMORY_TEXT.graph : MEMORY_TEXT.list}
        </button>
      ))}
    </fieldset>
  )
}

function Groups({
  notes,
  open,
  only,
  chosen,
  wide,
  onGroup,
  onOpen,
}: {
  notes: Notes
  open: MemoryNoteGroup | null
  /** A phone shows an opened group alone. */
  only: boolean
  chosen: Note | null
  wide: boolean
  onGroup: (g: MemoryNoteGroup | null) => void
  onOpen: (root: string, path: string) => void
}) {
  const shown = only ? notes.groups.filter((g) => g.group === open) : notes.groups
  return (
    <div data-testid="memory-list">
      {shown.map(({ group, notes: all }) => {
        const whole = open === group
        const first = all.slice(0, FIRST[group])
        // the note on screen stays in the list, also when its group shows only the first few
        const rows = whole ? all : chosen?.group === group && !first.includes(chosen) ? [...first, chosen] : first
        const more = all.length > FIRST[group] && !only
        const head = (
          <>
            <h2 className="m-0 text-sm font-semibold">{MEMORY_TEXT.group[group]}</h2>
            <span className="flex items-center gap-0.5 text-text-2">
              {all.length.toLocaleString()}
              {more && !wide && <IconChevron width={14} height={14} />}
            </span>
          </>
        )
        const line = 'flex w-full items-center justify-between px-4 pt-3 pb-1 text-left text-sm'
        return (
          <section key={group} aria-label={MEMORY_TEXT.group[group]} className="pb-1">
            {more ? (
              <button
                type="button"
                className={cn(
                  line,
                  'relative hover:underline after:absolute after:inset-x-0 after:-top-1 after:-bottom-1',
                )}
                {...(wide ? { 'aria-expanded': whole } : {})}
                title={MEMORY_TEXT.showAll(all.length)}
                onClick={() => onGroup(whole ? null : group)}
              >
                {head}
              </button>
            ) : (
              <div className={line}>{head}</div>
            )}
            <Rows key={String(whole)} rows={rows} chosen={chosen}>
              {(n) => (
                <li key={n.i} className="px-2">
                  <button
                    type="button"
                    aria-current={n === chosen ? 'true' : undefined}
                    className={cn(
                      'flex min-h-11 w-full items-center gap-2.5 rounded-button px-2.5 text-left text-base',
                      n === chosen ? 'bg-surface-2 font-semibold' : 'hover:bg-surface-2/60',
                    )}
                    onClick={() => onOpen(n.root, n.path)}
                  >
                    <IconFile width={18} height={18} className="shrink-0 text-text-2" />
                    <span className="truncate">{n.name}</span>
                  </button>
                </li>
              )}
            </Rows>
          </section>
        )
      })}
    </div>
  )
}

/** A long group is drawn a screenful or two at a time: the next notes come before the owner has scrolled to the end. */
const ROWS = 100
function Rows({ rows, chosen, children }: { rows: Note[]; chosen: Note | null; children: (n: Note) => ReactNode }) {
  const [many, setMany] = useState(() => Math.max(ROWS, chosen ? rows.indexOf(chosen) + 1 : 0))
  const end = useRef<HTMLLIElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `many` looks again, for when the end is still near
  useEffect(() => {
    if (!end.current) return
    const io = new IntersectionObserver((seen) => {
      if (seen.some((e) => e.isIntersecting)) setMany((n) => n + ROWS)
    })
    io.observe(end.current)
    return () => io.disconnect()
  }, [many])
  return (
    <ul className="relative m-0 list-none p-0">
      {rows.slice(0, many).map(children)}
      {rows.length > many && (
        <li ref={end} aria-hidden="true" className="absolute bottom-0 h-[60rem] max-h-full w-px" />
      )}
    </ul>
  )
}

function Found({
  found,
  notes,
  onOpen,
}: {
  found: ReturnType<typeof useNoteSearch>
  notes: Notes
  onOpen: (root: string, path: string) => void
}) {
  const nameOf = useMemo(() => linkNames(notes), [notes])
  if (!found) return <Say>{MEMORY_TEXT.loading}</Say>
  if ('error' in found) return <Say>{found.error}</Say>
  return (
    <>
      {found.reading && (
        <p role="status" className="m-0 px-4 py-2 text-sm text-text-2">
          {MEMORY_TEXT.reading}
        </p>
      )}
      {found.hits.length === 0 && <Say>{MEMORY_TEXT.none}</Say>}
      <ul className="m-0 list-none p-0" data-testid="memory-results">
        {found.hits.map((h) => {
          const n = notes.all.find((x) => x.root === h.root_id && x.path === h.path)
          return (
            <li key={`${h.root_id}/${h.path}`}>
              <HitRow
                title={n?.name ?? h.title}
                {...plainSnippet(h.snippet, h.marks, h.title, nameOf)}
                {...(n ? { badge: MEMORY_TEXT.group[n.group] } : {})}
                onOpen={() => onOpen(h.root_id, h.path)}
              />
            </li>
          )
        })}
      </ul>
    </>
  )
}

function DayOne() {
  const agent = useAgentName()
  const { start, busy, error } = useStartSetup()
  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-5 overflow-y-auto px-8 pb-16 text-center"
      data-testid="memory-empty"
    >
      <PotteryFrieze />
      <h2 className="m-0 font-display text-2xl font-semibold">{MEMORY_TEXT.emptyTitle}</h2>
      <p className="m-0 max-w-[24rem] text-base text-text-2">{MEMORY_TEXT.empty(agent)}</p>
      <Button className="min-h-12 shrink-0 px-6 py-2 text-base" aria-busy={busy} onClick={start}>
        {MEMORY_TEXT.tell(agent)}
      </Button>
      {error && <FailureNote said={error} className="m-0 text-sm text-danger" />}
    </div>
  )
}

/** Nyx, for an owner who has connected one: a quiet row under everything else. Nobody else sees it. */
function NyxRow() {
  const url = useTalos((s) => s.config?.memory?.nyx_url)
  if (!url || !nyxOpenUrl(url)) return null
  return (
    <Link
      to="/memory/nyx"
      className="flex min-h-11 shrink-0 items-center justify-between border-t border-line/60 px-4 pb-[env(safe-area-inset-bottom)] text-sm text-text-2 no-underline hover:text-text"
      data-testid="memory-nyx"
    >
      {MEMORY_TEXT.nyx}
      <IconChevron width={16} height={16} />
    </Link>
  )
}
