// Inbox logic (spec 8.2 `/t/inbox`). Pure, so the plain-text and link rules are unit-testable.
import { HttpsUrl, type InboxItemT } from '@talos-app/protocol'

export type InboxTab = 'priority' | 'other'

export const isPriority = (i: InboxItemT): boolean => i.priority !== 'low'

/** Items that still need a decision: not done, not snoozed. */
export const isOpen = (i: InboxItemT): boolean => i.state === 'new' || i.state === 'read'

export function tabItems(items: InboxItemT[], tab: InboxTab): InboxItemT[] {
  return items
    .filter(isOpen)
    .filter((i) => (tab === 'priority' ? isPriority(i) : !isPriority(i)))
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
}

export function tabCounts(items: InboxItemT[], offsets?: Record<InboxTab, number>): Record<InboxTab, number> {
  const open = items.filter(isOpen)
  const priority = open.filter(isPriority).length
  return {
    priority: Math.max(0, priority + (offsets?.priority ?? 0)),
    other: Math.max(0, open.length - priority + (offsets?.other ?? 0)),
  }
}

/** `href` only for http(s) URLs that pass the protocol's `HttpsUrl`; anything else (javascript:, data:) is dropped. */
export function safeHref(url: string | undefined): string | null {
  if (!url) return null
  const r = HttpsUrl.safeParse(url)
  return r.success ? r.data : null
}

/** The apps an item's link usually opens, by host: the host itself, or any name under it when it starts with a dot. */
const PLACES: readonly (readonly [host: string, name: string])[] = [
  ['mail.google.com', 'Gmail'],
  ['calendar.google.com', 'Google Calendar'],
  ['github.com', 'GitHub'],
  ['linear.app', 'Linear'],
  ['.atlassian.net', 'Jira'],
  ['.slack.com', 'Slack'],
  ['.stripe.com', 'Stripe'],
  ['.zoom.us', 'Zoom'],
]

/**
 * The words on an item's link: "Open in Gmail". The place comes from the address and not from the item's source, which
 * says who sent the item: a link that goes anywhere else names the host it goes to. `href` has passed `HttpsUrl`.
 */
export function openLinkLabel(href: string): string {
  const { hostname } = new URL(href)
  const place = PLACES.find(([host]) => (host.startsWith('.') ? hostname.endsWith(host) : hostname === host))
  return place ? `Open in ${place[1]}` : `Open on ${hostname.replace(/^www\./, '')}`
}

export const TRUNCATED_NOTICE = 'Some mail was skipped: more than 200 messages arrived at once.'

export const unreadableNotice = (n: number) =>
  n === 1 ? '1 item could not be read and is left out.' : `${n} items could not be read and are left out.`
