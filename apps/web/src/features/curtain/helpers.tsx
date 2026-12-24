// The helpers of the main agent in the first line of "Behind the curtain": how many work right now and at what, with the list one tap below.
// Commands and watchers in the background are no helpers. What a helper does are the agent's own few words, so they stand here only when they
// read as plain words. The Mac's list does not say for which thread a helper works, so nothing here does.
import { AGENT_ENDED_STATUSES, type AgentRowT } from '@talos-app/protocol'
import { clockTime } from '../../lib/format.ts'
import { cn } from '../../ui/cn.ts'
import { useAgentsView } from '../agents/AgentsList.tsx'
import { isExpired, plural, SHELL_KINDS } from '../agents/logic.ts'
import { MOD_FRESH_MS } from '../session/logic.ts'

const WORKS: readonly string[] = ['pending', 'running', 'waiting']
const ENDED: readonly string[] = AGENT_ENDED_STATUSES
const NAMED_MAX = 3
const NAME_MAX = 60
// a word, a short name in capitals (PDF), a word with a hyphen or an apostrophe, or a small number
const WORD =
  /^["'\u2018\u201c(]?(?:\p{L}\p{Ll}*(?:['\u2019-]\p{L}\p{Ll}*){0,2}|\p{Lu}{2,6}s?|\p{Lo}+|\d{1,4})["'\u2019\u201d)]?[,.;:!?]?$/u

// a command typed out, or a password, PIN or key with its value
const NOT_WORDS =
  /^(?:git|gh|npm|npx|pnpm|yarn|bun|node|python3?|cd|ls|rm|mv|cp|cat|curl|ssh|sudo|bash|sh)\s|\b(?:pass(?:word|code|phrase)|pin|secret|token|key|code)s?\b.*[:\d]/i

/** What a helper does, or undefined when the words hold anything like a path, code or an id. */
export function helperName(title: string): string | undefined {
  const t = title.trim()
  return t.length <= NAME_MAX &&
    t !== '' &&
    !NOT_WORDS.test(t) &&
    t.split(/\s+/).every((w) => w === '&' || WORD.test(w))
    ? t
    : undefined
}

/** The rows that are helpers, and how many of them work right now. */
export function helpersOf(rows: readonly AgentRowT[], now: number): { rows: AgentRowT[]; working: AgentRowT[] } {
  const all = rows.filter((r) => !SHELL_KINDS.includes(r.kind) && !isExpired(r, now))
  const working = all.filter((r) => WORKS.includes(r.status))
  return { working, rows: [...working, ...all.filter((r) => ENDED.includes(r.status))] }
}

/** "3 helpers: checking the tests, writing the text and 1 more" */
export function helpersLine(working: readonly AgentRowT[]): string {
  const names = [...new Set(working.map((r) => helperName(r.title)))].filter((n) => n !== undefined)
  const said = names
    .slice(0, NAMED_MAX)
    .map((n) => (/^\p{Lu}\p{Ll}/u.test(n) ? n.charAt(0).toLowerCase() + n.slice(1) : n))
  const count = plural(working.length, 'helper')
  const more = working.length - said.length
  return said.length === 0 ? count : `${count}: ${said.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

/** The main agent's helpers as the Mac reports them now: none when it doesn't, after a restart, or when this device can't hear it. */
export function useHelpers(main: boolean, now: number): { rows: AgentRowT[]; working: AgentRowT[] } {
  const { snap, offline } = useAgentsView()
  // the Mac says a list that still holds again every few seconds; an older one is from before a restart
  const fresh = snap !== undefined && now - Date.parse(snap.at) <= MOD_FRESH_MS
  return helpersOf(main && !offline && fresh ? snap.rows : [], now)
}

const when = (r: AgentRowT): string => {
  if (r.status === 'failed') return "didn't finish"
  if (r.status === 'killed') return 'stopped'
  if (r.status === 'completed') return r.ended_at ? `done at ${clockTime(r.ended_at)}` : 'done'
  return r.started_at ? `since ${clockTime(r.started_at)}` : 'working'
}

/** What each helper does, since when, and whether it is done. */
export function HelpersList({ rows, id }: { rows: AgentRowT[]; id: string }) {
  return (
    <ul
      id={id}
      className="order-last m-0 flex max-h-60 w-full list-none flex-col gap-1 overflow-y-auto p-0 pb-1 pl-[1.125rem] text-sm"
    >
      {rows.map((r) => (
        <li key={r.id} data-testid="curtain-helper" className="flex items-baseline justify-between gap-3">
          <span className={cn('min-w-0 break-words', !WORKS.includes(r.status) && 'text-text-2')}>
            {helperName(r.title) ?? 'A helper'}
          </span>
          <span className="shrink-0 text-text-2">{when(r)}</span>
        </li>
      ))}
    </ul>
  )
}
