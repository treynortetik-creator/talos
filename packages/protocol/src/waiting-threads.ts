// Which threads wait on the owner with no card: the one rule behind Home's "Needs you" rows and the app icon's number, on the
// relay (in each push) and in the app. A thread waits when the agent marked it `needs_you` (set_status), or when its own session
// sits at a sign-in, a usage limit or a prompt at start (`workers.status`). Main's own wait (`main_needs_you`) has no thread of its
// own: Home shows it as one row on the thread Main answers in, and `mainWaitThreadId` says which thread the icon counts for it.
import { type DialogKindT, isChromeImportDialog, NEEDS_YOU_ACCOUNT_SWITCH } from './dialog-files.ts'
import { ownValue } from './ids.ts'
import { type CardT, cardExpiryMs, type ThreadStatusT } from './models.ts'
import type { StatusNeedsYouT, WorkersStatusT } from './thread-sessions.ts'
import { NEEDS_YOU_USAGE_LIMIT } from './worker-needs-you.ts'

/**
 * How long the Mac must be away, without a break, before the app says so and its sessions' waits stop counting: the screens,
 * the icon and the number in each push share it, so a short drop moves none of them.
 */
export const MAC_AWAY_GRACE_MS = 30_000

export type WaitingThreadsInput = {
  cards: ReadonlyArray<
    Pick<CardT, 'expires_at' | 'relay_expires_at' | 'thread_id'> & { state: string } & Partial<
        Pick<CardT, 'kind' | 'payload'>
      >
  >
  threads: ReadonlyArray<{ id: string; archived?: boolean; kind?: string }>
  /** Each thread's status, by thread id. */
  statuses?: Readonly<Record<string, Pick<ThreadStatusT, 'state'>>>
  /** The last `workers.status`. */
  workers?: WorkersStatusT | undefined
  /** The Mac is connected. Without it `workers` is the last picture, not a live wait. */
  mac_online?: boolean
  /** The thread Main answers in: where its own wait counts (`mainWaitThreadId`). */
  default_thread?: string | undefined
}

/** What a thread's own session waits on the owner for: only while the Mac is connected and its supervisor is reporting. */
export function liveSessionWait(
  s: Pick<WaitingThreadsInput, 'workers' | 'mac_online'>,
  threadId: string,
): StatusNeedsYouT | undefined {
  if (s.mac_online !== true || !s.workers?.supervisor_online) return undefined
  return s.workers.threads.find((t) => t.thread_id === threadId)?.needs_you
}

/**
 * The threads that wait on the owner with no card, once each. Archived and system threads are left out, and so is a thread
 * with an open card: the card stands for it, one that was altered on the way included (Home lists that one under "Can't verify").
 */
export function threadsWaitingWithoutCard(s: WaitingThreadsInput, nowMs: number): Set<string> {
  const covered = new Set(
    s.cards.filter((c) => c.state === 'pending' && cardExpiryMs(c) > nowMs).map((c) => c.thread_id),
  )
  return new Set(
    s.threads
      .filter((t) => t.archived !== true && t.kind !== 'system' && !covered.has(t.id))
      .filter((t) => ownValue(s.statuses ?? {}, t.id)?.state === 'needs_you' || liveSessionWait(s, t.id) !== undefined)
      .map((t) => t.id),
  )
}

/**
 * The dialog cards that can be the same prompt as Main's wait, by the wait's `kind`. A kind that is not here (`a prompt`, `not
 * answering`, the computer-use screen) has no card: a second row is better than a wait Home never mentions.
 */
const MAIN_CARD_KINDS: ReadonlyMap<string, readonly DialogKindT[]> = new Map<string, readonly DialogKindT[]>([
  ['sign in', ['login']],
  [NEEDS_YOU_USAGE_LIMIT, ['usage_limit']],
  ['trust this folder', ['trust']],
  ['approve a project MCP server', ['mcp_consent']],
  ['bypass permissions', ['bypass']],
  ['development channels', ['dev_channels']],
  [NEEDS_YOU_ACCOUNT_SWITCH, ['account_switch']],
  ['an unknown question', ['agent_question', 'tool_permission', 'generic_select']],
])

/**
 * The card asks what the wait is about, in Main's thread. The Chrome import card is Talos's own question, whoever's thread it is in.
 * The card with Claude's sign-in link signs the whole account in, Main too, so it counts from any thread. (Home's rule, #2165.)
 */
export function isMainWaitCard(
  c: { kind?: string; payload?: unknown; thread_id: string },
  wait: { thread_id: string; kind: string },
): boolean {
  if (c.kind !== 'dialog') return false
  const p = c.payload as { dialog_kind?: DialogKindT; dialog_id?: unknown; signin_url?: unknown } | undefined
  if (c.thread_id !== wait.thread_id && !p?.signin_url) return false
  if (typeof p?.dialog_id === 'string' && isChromeImportDialog(p.dialog_id)) return false
  return p?.dialog_kind !== undefined && (MAIN_CARD_KINDS.get(wait.kind)?.includes(p.dialog_kind) ?? false)
}

/**
 * The thread that counts for Main's own wait (`main_needs_you`), or undefined: it waits on nothing, the Mac is not connected, or a card
 * for that same prompt is open (the card counts it). Like Home's row it is on the thread Main answers in, whatever that thread's kind.
 */
export function mainWaitThreadId(s: WaitingThreadsInput, nowMs: number): string | undefined {
  const needs = s.workers?.main_needs_you
  if (!needs || s.mac_online !== true || !s.workers?.supervisor_online) return undefined
  const id = s.default_thread ?? 'general'
  if (!s.threads.some((t) => t.id === id)) return undefined
  const wait = { thread_id: id, kind: needs.kind }
  const covered = s.cards.some(
    (c) => c.state === 'pending' && cardExpiryMs(c) > nowMs && isMainWaitCard({ ...c, thread_id: c.thread_id }, wait),
  )
  return covered ? undefined : id
}
