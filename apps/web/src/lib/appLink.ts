// A link in an answer to one of Talos's own pages ("[Settings](/settings)") opens that page in this window. An agent writes the link,
// so only the pages listed here open, and only as a plain address: no query, no fragment, no encoded or dotted path. A page that
// starts, sends, signs in or takes something over as it opens is left out on purpose: the terminal, the browser, driving mode,
// share, pairing, sign-in, the welcome check and notification references. A new page is not reachable this way until it is added.
import { CardId, ScheduleId, ThreadId } from '@talos-app/protocol'

const PAGES: ReadonlySet<string> = new Set([
  '/',
  '/home', // the first thread with the bell open, as is `/needs-you`
  '/needs-you',
  '/threads',
  '/schedules',
  '/schedules/new',
  '/schedules/heartbeat/new',
  '/settings',
  '/search',
  '/memory',
  '/files',
  '/help',
])

/** The page `href` names, as the path to open, or null when it is not a plain link to a listed page. */
export function parseAppLink(href: string): string | null {
  const path = href.replace(/([^/])\/$/, '$1')
  if (PAGES.has(path)) return path
  const thread = /^\/t\/([^/]+)(?:\/overview)?$/.exec(path)
  if (thread) return ThreadId.safeParse(thread[1]).success ? path : null
  const card = /^\/card\/([^/]+)$/.exec(path)
  if (card) return CardId.safeParse(card[1]).success ? path : null
  const schedule = /^\/schedules\/([^/]+)$/.exec(path)
  if (schedule) return ScheduleId.safeParse(schedule[1]).success ? path : null
  // An unknown section shows the Settings list.
  return /^\/settings\/[a-z][a-z-]{0,39}$/.test(path) ? path : null
}
