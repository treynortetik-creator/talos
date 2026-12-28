// Pure helpers shared by the service worker and the tests. The payload is a fixed template, or for a reply the thread name
// and a short preview the relay put in the same title and body fields (spec 3.7); the worker shows whichever it gets.
import { CARD_PUSH_ACTIONS, CardId, MsgId, PushPayload, type PushPayloadT, ThreadId } from '@talos-app/protocol'

export type ShownNotification = {
  title: string
  options: {
    body: string
    tag?: string
    actions?: Array<{ action: string; title: string }>
    renotify?: boolean
    icon: string
    badge: string
    data: { navigate: string; kind: PushPayloadT['talos']['kind']; thread_id?: string; card_id?: string }
  }
  badge?: number
}

export function parsePush(raw: unknown): PushPayloadT | null {
  const res = PushPayload.safeParse(raw)
  return res.success ? res.data : null
}

export function notificationFromPayload(p: PushPayloadT): ShownNotification {
  const n = p.notification
  const actions = p.talos.kind === 'reply' && p.talos.thread_id ? [CARD_PUSH_ACTIONS.reply] : p.talos.actions
  const review = p.talos.kind === 'card' && p.talos.card_id && !actions?.includes(CARD_PUSH_ACTIONS.approve)
  return {
    title: n.title,
    options: {
      body: n.body,
      ...(review
        ? { actions: [{ action: 'TALOS_ACT_OPEN', title: 'Open' }] }
        : actions && {
            actions: actions.map((action) => ({
              action,
              title: action === CARD_PUSH_ACTIONS.approve ? 'Approve' : 'Reply',
            })),
          }),
      ...(n.tag ? { tag: n.tag } : {}),
      ...(n.tag && n.renotify ? { renotify: true } : {}),
      icon: '/brand/talos/talos-icon-192.png',
      badge: '/brand/talos/talos-icon-192.png' /* TODO(assets): badge-96.png once the Codex set lands */,
      data: {
        navigate: n.navigate,
        kind: p.talos.kind,
        ...(p.talos.thread_id ? { thread_id: p.talos.thread_id } : {}),
        ...(p.talos.card_id ? { card_id: p.talos.card_id } : {}),
      },
    },
    ...(n.app_badge !== undefined ? { badge: n.app_badge } : {}),
  }
}

/** What a push that is not a valid PushPayload shows: fixed text, never anything from the payload. */
export function fallbackNotification(): ShownNotification {
  return {
    title: 'Talos',
    options: {
      body: 'You have an update.',
      tag: 'talos-update',
      icon: '/brand/talos/talos-icon-192.png',
      badge: '/brand/talos/talos-icon-192.png',
      data: { navigate: '/', kind: 'system' },
    },
  }
}

/** The notification for any push body. Browsers can revoke a subscription whose pushes show nothing, so never skip. */
export function notificationForPush(raw: unknown): ShownNotification {
  const payload = parsePush(raw)
  return payload ? notificationFromPayload(payload) : fallbackNotification()
}

export function notificationClickTarget(
  action: string,
  data: ShownNotification['options']['data'] | null,
  origin: string,
): string {
  const reply = action === CARD_PUSH_ACTIONS.reply
  if (data?.kind === 'card' && CardId.safeParse(data.card_id).success)
    return `/card/${data.card_id}${reply ? '?reply=1' : ''}`
  if (reply && data?.kind === 'reply' && ThreadId.safeParse(data.thread_id).success)
    return `/t/${data.thread_id}?reply=1`
  return safeNavigateTarget(data?.navigate, origin)
}

/** Only in-scope, same-origin paths are ever opened from a notification click. Anything else falls back to `/`. */
export function safeNavigateTarget(raw: unknown, origin: string): string {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/'
  try {
    const u = new URL(raw, origin)
    return u.origin === origin ? `${u.pathname}${u.search}${u.hash}` : '/'
  } catch {
    return '/'
  }
}

/**
 * True when the owner is looking at the live thread this push is about: a visible, focused window of this app sits on
 * `/t/<thread_id>`. The push still has to be shown (browsers revoke a subscription whose pushes show nothing), so the
 * service worker shows it silently and closes it again. A payload without a thread id (Apple pushes name only General and
 * Inbox; any other thread is an opaque reference) never matches.
 */
export function viewingPushThread(
  raw: unknown,
  windows: ReadonlyArray<{ url: string; visibilityState?: string; focused?: boolean }>,
  origin: string,
): boolean {
  const threadId = parsePush(raw)?.talos.thread_id
  if (!threadId) return false
  return windows.some((w) => {
    if (w.visibilityState !== 'visible' || w.focused !== true) return false
    try {
      const u = new URL(w.url)
      return u.origin === origin && u.pathname === `/t/${threadId}` && !MsgId.safeParse(u.searchParams.get('m')).success
    } catch {
      return false
    }
  })
}

/**
 * The icon number a push may set. While the owner is looking at the push's thread the page owns the number: the relay built
 * the push before the page's read reached it, so its count is one too high. Nothing would put the page's number back.
 */
export function pushBadgeToApply(badge: number | undefined, seen: boolean): number | undefined {
  return seen ? undefined : badge
}
