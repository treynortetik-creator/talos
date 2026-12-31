// What the palette lists. Pure: the Palette component feeds it the live threads, cards and commands.
import type { CardT, InventoryCommandT } from '@talos-app/protocol'
import { type ActionSpec, chordLabel, isActive, type KeyEntry } from '../../lib/keymap.ts'
import { foldSearchQuery, rankSearchGroups, scoreSearchTerms } from '../../lib/paletteSearch.ts'
import { type SettingEntry, settingKey, settingsLink } from '../settings/settingsIndex.ts'
import { type AppearanceNow, type AppearanceSet, appearanceChoices, PAGE_ENTRIES } from './appearance.ts'
import { scoreThreadSearch, type ThreadOpenStats, type ThreadSearchSubject } from './frecency.ts'
import type { PalettePage } from './store.ts'
import { PALETTE_TEXT } from './text.ts'

export type PaletteRun =
  | { type: 'act'; act: ActionSpec }
  | { type: 'privacy' }
  | { type: 'search'; q: string }
  | { type: 'slash'; cmd: InventoryCommandT }
  | { type: 'page'; page: Exclude<PalettePage, 'root'> }
  /** A looks choice: applied on the spot, and the box stays open so the next one can be tried. */
  | { type: 'look'; set: AppearanceSet }

export type PaletteItem = {
  id: string
  label: string
  hint?: string
  shortcut: string
  /** On a recent-threads row: the list draws its heading above it. */
  recent?: boolean
  run: PaletteRun
  /** A command the composer's picker would block: shown, with why, and never run. */
  disabled?: boolean
  /** The thread this row opens, with when and how often it was opened on this device. */
  thread?: { id: string; opens?: ThreadOpenStats | undefined; onScreen?: boolean }
  /** The part of the hint that finds it, from its first letter (default: all of the hint). */
  shown?: string
  /** Words not on screen that find it too. */
  terms?: readonly string[]
}

/** Threads listed first on an empty box. */
export const RECENT_THREAD_LIMIT = 12

/** Entries the palette offers besides the threads (digits, the palette itself, Esc and the unwired Call are not items). */
const OFFERED = [
  'needsYou',
  'topCard',
  'newThread',
  'searchMessages',
  'schedules',
  'memory',
  'settings',
  'shortcuts',
  'findInThread',
  'sessionPanel',
  'sidebar',
  'chatWidth',
  'threadPrev',
  'threadNext',
  'reportBug',
]

export type ItemInput = {
  mode: 'palette'
  query: string
  keymap: readonly KeyEntry[]
  macApp: boolean
  /** Mac glyphs (⌘K) rather than Ctrl+K. */
  mac: boolean
  /** Phones show no shortcuts. */
  showKeys: boolean
  /** `onScreen`: shown now, on its own screen or a card's, so it is not listed as a recent one. */
  threads: ReadonlyArray<{ id: string; name: string; opens?: ThreadOpenStats | undefined; onScreen?: boolean }>
  cards: ReadonlyArray<Pick<CardT, 'id' | 'title' | 'thread_id'>>
  /** The thread whose own screen this is: Search this thread and `/` commands act on it. */
  currentThreadId: string | null
  /** Only for a query that starts with `/`; each carries the composer picker's own blocked rule. */
  commands: ReadonlyArray<{ cmd: InventoryCommandT; disabled: boolean; reason: string; badge: string; warning: string }>
  /** Whether the Session panel can be toggled here. */
  hasSession: boolean
  /** Whether the sidebar exists at this width. */
  hasSidebar: boolean
  /** The settings this device has (useSettingsHere). */
  settings: readonly SettingEntry[]
  privateHidden?: boolean
  /** Where "Side chat" opens one under the default thread; absent where that is not possible. */
  sideChatPath?: string | undefined
  /** The page on screen (default: the root list) and what the looks are set to now. */
  page?: PalettePage
  look?: AppearanceNow
  /** The time to measure use from (default: now). */
  now?: number
}

/** Best matches first, group by group; a typo is forgiven only when no word starts with what was typed. */
function ranked(i: ItemInput, groups: ReadonlyArray<readonly PaletteItem[]>): PaletteItem[] {
  const q = foldSearchQuery(i.query)
  const now = i.now ?? Date.now()
  const score = (it: PaletteItem, o: { readonly typos: boolean }) => {
    if (it.thread) {
      const subject: ThreadSearchSubject = { title: it.label, opens: it.thread.opens }
      return scoreThreadSearch(q, subject, now, o)
    }
    return scoreSearchTerms(q, [it.label, ...(it.terms ?? [])], { ...o, shown: it.shown ?? it.hint })
  }
  return rankSearchGroups(
    groups.map((items, group) => ({ group, items })),
    score,
  ).flatMap((g) => g.ranked.map((r) => r.item))
}

export function buildItems(i: ItemInput): PaletteItem[] {
  const q = i.query.trim()
  const keys = (entry: KeyEntry | undefined) =>
    entry && i.showKeys && isActive(entry, i.macApp) ? chordLabel(entry.chord, i.mac) : ''
  const byId = new Map(i.keymap.map((e) => [e.id, e]))

  const look = i.look ? appearanceChoices(i.look) : []
  const lookItem = (c: (typeof look)[number]): PaletteItem => ({
    id: c.id,
    label: c.label,
    ...(c.current ? { hint: PALETTE_TEXT.current } : {}),
    shortcut: '',
    run: { type: 'look', set: c.set },
  })
  // inside a page: just its choices, narrowed by what is typed
  if (i.mode === 'palette' && i.page && i.page !== 'root') {
    const inPage = look.filter((c) => c.page === i.page).map(lookItem)
    return q ? ranked(i, [inPage]) : inPage
  }

  const own: PaletteItem[] = []
  for (const id of OFFERED) {
    const entry = byId.get(id)
    if (!entry || !isActive(entry, i.macApp)) continue
    if (id === 'topCard' && i.cards.length === 0) continue
    if (id === 'findInThread' && !i.currentThreadId) continue
    if (id === 'sessionPanel' && !i.hasSession) continue
    if (id === 'sidebar' && !i.hasSidebar) continue
    // the Settings section that lists the shortcuts is not on a phone, so neither is the item that opens it
    if (id === 'shortcuts' && !i.showKeys) continue
    own.push({
      id: entry.id,
      label: entry.label,
      shortcut: keys(entry),
      run: id === 'searchMessages' && q ? { type: 'search', q: i.query.trim() } : { type: 'act', act: entry.act },
      ...(id === 'searchMessages' && q ? { hint: PALETTE_TEXT.searchHint } : {}),
    })
  }
  const at = own.findIndex((x) => x.id === 'newThread') + 1
  if (i.sideChatPath)
    own.splice(at, 0, {
      id: 'sideChat',
      label: 'Side chat',
      shortcut: '',
      run: { type: 'act', act: { kind: 'nav', to: i.sideChatPath } },
    })
  // numbered as the sidebar numbers them; opening goes by id
  const threads: PaletteItem[] = i.threads.map((t, n) => {
    return {
      id: `thread-${t.id}`,
      label: t.name,
      shortcut: n < 9 ? keys(byId.get(`thread${n + 1}`)) : '',
      run: { type: 'act', act: { kind: 'nav', to: `/t/${t.id}` } },
      thread: t,
    }
  })
  // A command is listed only for a query that starts with `/`: a plain word is a search, and Enter must never send a command.
  const cmds: PaletteItem[] =
    i.currentThreadId && q.startsWith('/')
      ? i.commands.map(({ cmd, disabled, reason, badge, warning }) => ({
          id: `slash-${cmd.source}-${cmd.name}`,
          label: `/${cmd.name}`,
          hint: disabled ? reason : warning || badge,
          ...(disabled ? { disabled: true } : {}),
          shortcut: '',
          run: { type: 'slash', cmd },
        }))
      : []
  // Single settings are listed only for a typed query: a blank palette stays short.
  const settings: PaletteItem[] = q
    ? i.settings.map((e) => ({
        id: `setting-${settingKey(e)}`,
        label: e.anchor === 'hide-private-details' && i.privateHidden ? 'Show private details' : e.label,
        hint: `Settings · ${e.where}`,
        // not "Settings", which every one of them says
        shown: e.where,
        terms: [e.terms],
        shortcut: '',
        run:
          e.anchor === 'hide-private-details'
            ? { type: 'privacy' }
            : { type: 'act', act: { kind: 'nav', to: settingsLink(e) } },
      }))
    : []
  // Search messages stays last: it is what you get when nothing else matches.
  const search = own.filter((x) => x.id === 'searchMessages')
  const pages: PaletteItem[] = look.length
    ? PAGE_ENTRIES.map((p) => ({
        id: `page-${p.page}`,
        label: p.label,
        shortcut: '',
        run: { type: 'page', page: p.page },
      }))
    : []
  // the choices inside the pages are also found from the root: typing "dark" offers "Theme: Dark"
  const nested: PaletteItem[] = q ? look.map(lookItem) : []
  const actions = [...own.filter((x) => x.id !== 'searchMessages'), ...pages]
  if (!q) {
    // the thread on screen would always lead the recent ones, so it stays below
    const openedAt = (it: PaletteItem) => it.thread?.opens?.openedAt ?? 0
    const recent = threads
      .filter((it) => !it.thread?.onScreen && openedAt(it) > 0)
      .sort((a, b) => openedAt(b) - openedAt(a))
      .slice(0, RECENT_THREAD_LIMIT)
      .map((it) => ({ ...it, recent: true }))
    const shown = new Set(recent.map((it) => it.id))
    return [...recent, ...actions, ...threads.filter((it) => !shown.has(it.id)), ...search]
  }
  return [...cmds, ...ranked(i, [actions, threads, settings, nested]), ...search]
}
