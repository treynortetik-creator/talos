// Fixed sentences for the look-ups of two well-known connectors, mail and calendar, so such a card stays calm while the explanation is
// still coming or did not come. Only for the actions named here, by their whole name, and only when every field has words: any other
// action, field or value gives null, and the card says what it says of any connector. Nothing here writes or sends. Pure.
import { ordinaryText, SECRET_LIKE } from './index.ts'

type Kind = 'events' | 'calendars' | 'mail' | 'labels'
const LOOKUPS: Readonly<Record<string, Kind>> = {
  mcp__claude_ai_Google_Calendar__list_events: 'events',
  mcp__claude_ai_Google_Calendar__search_events: 'events',
  mcp__claude_ai_Google_Calendar__list_calendars: 'calendars',
  mcp__claude_ai_Gmail__search_threads: 'mail',
  mcp__claude_ai_Gmail__search_messages: 'mail',
  mcp__claude_ai_Gmail__list_threads: 'mail',
  mcp__claude_ai_Gmail__list_messages: 'mail',
  mcp__claude_ai_Gmail__list_labels: 'labels',
}
export const isPlainLookup = (tool: string): boolean => Object.hasOwn(LOOKUPS, tool)

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/**
 * "Dec 1, 2026" or "Dec 1, 2026 at 09:30", as written in the call. A time with an offset of its own says it ("16:00 UTC"), and where the
 * call names a zone it is that zone's time first: "Dec 1, 2026 at 9:00 AM Chicago time (15:00 UTC)".
 */
function dayWords(v: unknown, zone?: unknown): string | null {
  const m =
    typeof v === 'string' &&
    /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d:\d\d)(?::\d\d(?:\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)?)?$/.exec(v)
  if (!m || Number.isNaN(Date.parse(v as string))) return null
  const day = `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`
  if (!m[4]) return day
  const own = `${m[4]}${m[5] ? ` UTC${m[5].replace('Z', '')}` : ''}`
  const place = m[5] ? zoneWords(zone) : null
  if (!place) return `${day} at ${own}`
  const there = new Intl.DateTimeFormat('en-US', {
    timeZone: zone as string,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
    .format(new Date(v as string))
    .replace(/\s/g, ' ')
    .replace(/, (?=\d+:)/, ' at ')
  return `${there} ${place} time (${there.startsWith(`${day} at`) ? '' : `${day} at `}${own})`
}
/** "Paris" for a time zone this device knows by that very name. */
function zoneWords(v: unknown): string | null {
  if (typeof v !== 'string' || !/^[A-Z][A-Za-z]+(?:\/[A-Z][A-Za-z_]+){1,2}$/.test(v)) return null
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v })
    return (v.split('/').at(-1) as string).replace(/_/g, ' ')
  } catch {
    return null
  }
}
/** A search for these finds the messages that let somebody sign in: as good as a password. */
export const SIGN_IN_CODES = /\b(?:(?:pass)?codes?|one[\s-]?time|otp|verif\w*|2fa|two[\s-]?factor)\b/i
const searchWords = (v: unknown): string | null =>
  ordinaryText(v, 80) && /^[\p{L}\p{N} .,@'-]+$/u.test(v) && !SECRET_LIKE.test(v) && !SIGN_IN_CODES.test(v)
    ? `\u201c${v}\u201d`
    : null
const countWords = (v: unknown): string | null =>
  Number.isInteger(v) && (v as number) > 0 && (v as number) <= 1000 ? String(v) : null
const calendarWords = (v: unknown): string | null =>
  v === 'primary' ? 'your main calendar' : (searchWords(v)?.replace(/^/, 'the calendar ') ?? null)

type Part = 'where' | 'text' | 'from' | 'until' | 'zone' | 'count'
const FIELDS: ReadonlyArray<[RegExp, Part, (v: unknown, zone?: unknown) => string | null, readonly Kind[]]> = [
  [/^calendar_?id$/i, 'where', calendarWords, ['events']],
  [/^(?:q|query|full_?text)$/i, 'text', searchWords, ['events', 'mail']],
  [/^(?:time_?min|start_?time)$/i, 'from', dayWords, ['events']],
  [/^(?:time_?max|end_?time)$/i, 'until', dayWords, ['events']],
  [/^time_?zone$/i, 'zone', zoneWords, ['events']],
  [/^(?:max_?results|page_?size)$/i, 'count', countWords, ['events', 'calendars', 'mail', 'labels']],
]

export function lookupWords(tool: string, connector: string, input: Record<string, unknown>): string | null {
  const kind = isPlainLookup(tool) ? LOOKUPS[tool] : undefined
  if (!kind) return null
  const got: Partial<Record<Part, string>> = {}
  const zone = Object.entries(input).find(([k]) => /^time_?zone$/i.test(k))?.[1]
  for (const [key, v] of Object.entries(input)) {
    const field = FIELDS.find(([name, , , kinds]) => name.test(key) && kinds.includes(kind))
    const words = field?.[2](v, zone) ?? null
    // two fields for one thing read two ways
    if (!field || words === null || got[field[1]] !== undefined) return null
    got[field[1]] = words
  }
  const what =
    kind === 'events'
      ? `looks at the events in ${got.where ?? 'your calendar'}`
      : kind === 'calendars'
        ? 'looks at the list of your calendars'
        : kind === 'labels'
          ? 'looks at the list of your mail labels'
          : 'looks through your mail'
  return [
    `With the connector \u201c${connector}\u201d, ${what}`,
    got.text ? ` for ${got.text}` : '',
    got.from ? `, from ${got.from}` : '',
    got.until ? `, until ${got.until}` : '',
    // left out where every time says its place already
    got.zone && ![got.from ?? got.until, got.until ?? got.from].every((t) => t?.endsWith(')'))
      ? `, in ${got.zone} time`
      : '',
    got.count ? `, at most ${got.count}` : '',
    '.',
  ].join('')
}
