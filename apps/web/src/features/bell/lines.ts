// The bell's lists, pure. `lines` is what the owner has to answer or fix, and its length is the only number the bell shows anywhere.
// `notices` have nothing to answer: they stand with the new messages and leave once their thread has been opened.
import {
  type CardT,
  cardExpiryMs,
  dialogOf,
  type Host,
  isMainWaitCard,
  NEEDS_YOU_UNTYPEABLE,
  type ThreadT,
} from '@talos-app/protocol'
import { plainTitle } from '@talos-app/protocol/plain-call'
import { RECENT_MS } from '../../lib/cardCache.ts'
import type { ClientState } from '../../lib/client.ts'
import { hostWords } from '../../lib/hostWords.ts'
import { awaitsOwner, expiredReasonLine, isAltered } from '../cards/logic.ts'
import { cardShownTitle } from '../cards/phonePermission.ts'
import { revealHidden } from '../cards/util.ts'
import { buildHome, type HomeRow } from '../home/groups.ts'
import { endedReason, rowReason, rowTitle } from '../home/rowWords.ts'
import { cardBackAt } from '../home/snooze.ts'
import type { MainWait } from '../thread-sessions/mainWait.ts'

export type BellKind = 'main' | 'unverified' | 'card' | 'failed' | 'thread'

export type BellLine = {
  key: string
  kind: BellKind
  title: string
  /** The fact that decides it. */
  fact: string
  /** The fact is a recipient or an amount: it is drawn whole, however many lines it takes. */
  whole?: true
  threadId: string
  threadName: string
  at: string
  to: string
  /** Home's own row, for Snooze and Mark done; absent where Home offers neither. */
  row?: HomeRow
}

/** `back`: when it is a line again; undefined when its time cannot be read. */
export type SnoozedLine = BellLine & { row: HomeRow; back: number | undefined }

export type Bell = {
  lines: BellLine[]
  /** What did not go through, and a thread that says it waits but not for what. Never counted. */
  notices: BellLine[]
  /** Everything snoozed, soonest back first. None of it is counted. */
  snoozed: SnoozedLine[]
}

type Input = Parameters<typeof buildHome>[0] & Partial<Pick<ClientState, 'config'>>

export type BellOptions = {
  nowMs: number
  cardNowMs?: number
  localSnoozed: ReadonlyMap<string, number>
  host?: Host | null
  mainWait?: MainWait | undefined
  /** Failed cards already opened on this device. */
  opened?: ReadonlySet<string>
  /** Whether the owner has had this thread open since then (relay time), on this device or another. */
  threadOpened?: (threadId: string, sinceMs: number) => boolean
  /** Lines marked done in the open popup, not yet sent: each with the `since` of the wait that was marked. */
  hidden?: ReadonlyMap<string, string | undefined>
}

// a line whose time is not known (`at` is '') sorts as the oldest
const oldestFirst = (a: BellLine, b: BellLine) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0)

/** The wait a thread's line stands for. A later wait of the same thread has another `since`. */
export const waitSince = (l: BellLine): string | undefined =>
  l.row?.kind === 'thread' ? l.row.status?.since : undefined

/**
 * When a failed card ended. A tap that came too late can carry no time at all: the card's expiry stands in, which may show
 * it a little longer. NaN when that cannot be read either.
 */
function failedAt(c: CardT): number {
  const timed = c.result?.at ?? c.resolution?.taken_at ?? c.resolution?.at
  return timed === undefined ? cardExpiryMs(c) : Date.parse(timed)
}

/**
 * The owner's tap reached the relay too late, so nothing ran. The card may not say which button it was; the line's words
 * are true either way, and one that says it was not the approval is left out.
 */
function arrivedLate(c: CardT): boolean {
  return (
    c.state === 'expired' && c.reason === 'mac_offline_too_long' && (c.resolution?.action ?? 'primary') === 'primary'
  )
}

export function failedByApproval(c: CardT): boolean {
  if (arrivedLate(c)) return true
  const failed = c.state === 'failed' || (c.state === 'done' && c.result?.ok === false)
  return failed && c.resolution?.action === 'primary'
}

/**
 * A Mac that only reports Claude signed out (presence) has no row on Home. Main's own wait, when the Mac sends one, is Home's
 * row and `buildHome` lists it; its login card, when there is one, is that line.
 */
function signinLine(s: Input, o: BellOptions): BellLine | null {
  if (s.connection !== 'online' || !s.presence?.bridge_online || o.mainWait) return null
  if ((s.presence as { main?: string }).main !== 'signin') return null
  const threadId = s.config?.default_thread ?? 'general'
  const asked = { thread_id: threadId, kind: 'sign in' }
  if (s.cards.some((c) => isMainWaitCard(c, asked) && awaitsOwner(c, o.cardNowMs ?? o.nowMs))) return null
  const fact = hostWords(o.host ?? null).signin
  if (!fact) return null
  const name = s.config?.agent.name ?? 'Talos'
  return {
    key: 'main',
    kind: 'main',
    title: `${name} is waiting for you`,
    fact,
    threadId,
    threadName: revealHidden(s.threads.find((t: ThreadT) => t.id === threadId)?.name ?? name),
    at: new Date(o.nowMs).toISOString(),
    to: `/t/${threadId}`,
  }
}

// money is a currency sign, or a currency code we know: in capitals, or in any case beside a figure ("612 eur")
const CODES =
  'USD|EUR|GBP|JPY|CHF|CAD|AUD|NZD|CNY|HKD|SGD|SEK|NOK|DKK|PLN|CZK|HUF|INR|BRL|MXN|ZAR|TRY|KRW|ILS|AED|SAR|THB'
const MONEY = new RegExp(`\\p{Sc}|\\b(?:${CODES})\\b`, 'u')
const CODE_BY_FIGURE = new RegExp(`\\p{Nd}\\s?(?:${CODES})\\b|\\b(?:${CODES})\\s?\\p{Nd}`, 'iu')
// a figure of any script
const FIGURE = /\p{Nd}/u

const AMOUNT_KEYS = ['total', 'amount', 'price', 'cost', 'due']
const AMOUNT_LABEL = /total|amount|price|cost|due|pay|fee|tax|deposit/i

/** Every field that could be an amount, a plain "Total" first, else as on the card. Which of them is paid is not guessed. */
function amountsOf(card: CardT): CardT['fields'] {
  const could = card.fields.filter(
    (f) =>
      AMOUNT_KEYS.includes(f.key) || AMOUNT_LABEL.test(f.label) || MONEY.test(f.value) || CODE_BY_FIGURE.test(f.value),
  )
  const plain = (f: CardT['fields'][number]) => /^total$/i.test(f.label.trim())
  return [...could.filter(plain), ...could.filter((f) => !plain(f))]
}

// "Order total" reads on in a sentence as "order total"; "VAT total" keeps its capitals
const readOn = (label: string) =>
  /^\p{Lu}[^\p{Lu}\p{Lt}]*$/u.test(label) ? label.charAt(0).toLowerCase() + label.slice(1) : label

/**
 * What a payment costs, in the card's own words and never worked out: the button when it has a figure, then every amount.
 * A lone amount is left out only when the button's one figure is that very text.
 */
function amountOf(card: CardT): string | undefined {
  const label = card.primary_label.trim()
  const button = FIGURE.test(label) ? [label] : []
  const fields = amountsOf(card)
  const [first, ...more] = fields
  if (!first) return button[0]
  const value = first.value.trim()
  const rest = label.slice(0, -value.length)
  if (more.length === 0 && FIGURE.test(value) && label.endsWith(value) && /^\P{Nd}*\s$/u.test(rest)) return label
  const parts = fields.map((f, i) => `${button.length + i === 0 ? f.label : readOn(f.label)} ${f.value}`)
  return [...button, ...parts].join(', ')
}

/** Who it goes to, when that is what decides the card: everyone, or the first three and how many are left. */
function recipientOf(card: CardT): string | undefined {
  if (card.kind !== 'email' && card.kind !== 'message') return undefined
  const all = card.destination.map((to) => `${to.label} ${to.value}`)
  if (all.length <= 3) return all.join(', ') || undefined
  return `${all.slice(0, 3).join(', ')} and ${all.length - 3} more`
}

const priceOf = (card: CardT) => (card.kind === 'purchase' ? amountOf(card) : undefined)

function cardFact(row: Extract<HomeRow, { kind: 'card' }>): string {
  const { card } = row
  const dialog = dialogOf(card)
  const question = dialog?.dialog_kind === 'agent_question' ? (dialog.questions?.[0]?.question ?? dialog.subject) : null
  const own = recipientOf(card) ?? priceOf(card) ?? question
  if (own) return revealHidden(own)
  // everything else reads as on Home, unless that only repeats the title
  const reason = rowReason(row)
  return reason === rowTitle(row) ? '' : reason
}

/** Why it did not go through, when plain words say it. What a tool or the computer answered is left to the card. */
function failedFact(card: CardT, host: Host | null): string {
  return revealHidden(expiredReasonLine(card, host) ?? endedReason(card))
}

/** A failed card's name after "Didn't go through:": no longer a question, and in plain words where its title names a tool. */
function endedName(card: CardT, named: string): string {
  const tool = card.kind === 'permission' && !isAltered(card) && /^Allow [\w.-]+\?$/.test(named)
  return (tool ? revealHidden(plainTitle(card)) : named).replace(/\?$/, '')
}

/** Words that say a thread waits, but not for what. */
export const saysNothing = (why: string | undefined) => /^(Waiting (for|on) you)?$/.test(why?.trim() ?? '')

/** Why a thread waits, when there is more to say than that it does: the title says that much. */
function threadFact(row: HomeRow): string {
  const why = rowReason(row)
  return saysNothing(why) ? '' : why
}

function lineOf(s: Input, row: HomeRow, kind: BellKind, host: Host | null = null): BellLine | null {
  if (row.kind === 'snoozed') return null
  const threadId = row.kind === 'card' ? row.card.thread_id : row.thread.id
  const threadName = revealHidden(s.threads.find((t: ThreadT) => t.id === threadId)?.name ?? threadId)
  // Main's own wait is Talos waiting, whatever thread it answers in
  const main = row.kind === 'thread' && row.mainWait === true
  const who = main ? (s.config?.agent.name ?? 'Talos') : threadName
  const named = row.kind === 'card' ? revealHidden(cardShownTitle(row.card)) : ''
  const ended = row.kind === 'card' && kind === 'failed' ? `Didn't go through: ${endedName(row.card, named)}` : named
  return {
    key: `${row.kind}:${row.id}`,
    kind: main ? 'main' : kind,
    title: row.kind === 'card' ? ended : `${who} is waiting for you`,
    // an altered card has not failed: its line is the warning alone
    fact:
      row.kind !== 'card'
        ? threadFact(row)
        : kind === 'unverified'
          ? rowReason(row)
          : kind === 'card'
            ? cardFact(row)
            : failedFact(row.card, host),
    ...(row.kind === 'card' && kind === 'card' && (recipientOf(row.card) ?? priceOf(row.card))
      ? { whole: true as const }
      : {}),
    threadId,
    threadName,
    at: row.at,
    to: row.kind === 'card' ? `/card/${row.card.id}` : `/t/${row.thread.id}`,
    ...(kind === 'card' || kind === 'thread' ? { row } : {}),
  }
}

/** Home's waiting rows as lines: unverified cards, cards in Home's order, then threads oldest first. */
function waiting(s: Input, o: BellOptions) {
  const model = buildHome(s, o)
  const rows = (id: string) => model.groups.find((g) => g.id === id)?.rows ?? []
  const of = (list: HomeRow[], kind: BellKind) => list.flatMap((r) => lineOf(s, r, kind) ?? [])
  const needs = rows('needs_you')
  return {
    snoozed: model.upNext
      .flatMap((r) => snoozedLine(s, o, r) ?? [])
      .sort((a, b) => (a.back ?? Number.POSITIVE_INFINITY) - (b.back ?? Number.POSITIVE_INFINITY) || 0),
    unverified: of(rows('flagged'), 'unverified').sort(oldestFirst),
    cards: of(
      needs.filter((r) => r.kind === 'card'),
      'card',
    ),
    threads: of(
      needs.filter((r) => r.kind === 'thread'),
      'thread',
    ).sort(oldestFirst),
  }
}

/** A row Home keeps under Up next because it is snoozed: a card, a thread, Main's own wait or an inbox item. */
function snoozedLine(s: Input, o: BellOptions, row: HomeRow): SnoozedLine | null {
  if (row.kind === 'snoozed') {
    const back = row.item.snooze_until ? Date.parse(row.item.snooze_until) : Number.NaN
    return {
      key: `inbox:${row.id}`,
      kind: 'thread',
      title: revealHidden(rowTitle(row)),
      fact: revealHidden(rowReason(row)),
      threadId: 'inbox',
      threadName: revealHidden(s.threads.find((t: ThreadT) => t.id === 'inbox')?.name ?? 'Inbox'),
      at: row.at,
      to: '/t/inbox',
      row,
      back: Number.isNaN(back) ? undefined : back,
    }
  }
  const back =
    row.kind === 'card'
      ? cardBackAt(o.localSnoozed, row.card, o.nowMs, o.cardNowMs ?? o.nowMs)
      : o.localSnoozed.get(row.id)
  // Up next also holds queued threads that nobody snoozed
  if (back === undefined || back <= o.nowMs) return null
  const line = lineOf(s, row, row.kind)
  if (!line) return null
  // a thread can be snoozed for new messages alone: it does not wait then
  const waits = row.kind !== 'thread' || row.mainWait || row.reason !== undefined || row.status?.state === 'needs_you'
  return { ...line, ...(waits ? {} : { title: line.threadName }), row, back }
}

/** Where the store of opened threads keeps the stuck wait that was on screen (its `since`): that time is of the first message that
 * could not be typed, long before the thread is called stuck, so having been in the thread after it says nothing. */
export const stuckKey = (threadId: string) => `stuck:${threadId}`

/** When this thread's session became stuck, while it is. */
export const stuckSince = (workers: Input['workers'], threadId: string): string | undefined => {
  const n = workers?.threads.find((w) => w.thread_id === threadId)?.needs_you
  return n?.kind === NEEDS_YOU_UNTYPEABLE ? n.since : undefined
}

export function buildBell(s: Input, o: BellOptions): Bell {
  const now = waiting(s, o)
  const cardNow = o.cardNowMs ?? o.nowMs
  // NaN is not "too old": a card with no readable time is listed
  const recent = (c: CardT) => !(cardNow - failedAt(c) >= RECENT_MS)
  const seen = (threadId: string, since: number) => o.threadOpened?.(threadId, since) === true
  const failed = s.cards
    .filter((c) => failedByApproval(c) && recent(c) && !o.opened?.has(c.id) && !seen(c.thread_id, failedAt(c)))
    .flatMap((card) => {
      // no age is claimed for a time that is unknown or has not come
      const ended = failedAt(card)
      const at = ended <= cardNow ? new Date(ended).toISOString() : ''
      const row: HomeRow = { kind: 'card', id: card.id, card, thread: undefined, at }
      return lineOf(s, row, 'failed', o.host ?? 'mac') ?? []
    })
    .sort(oldestFirst)
  const shown = (l: BellLine) => !o.hidden?.has(l.key) || o.hidden.get(l.key) !== waitSince(l)
  const signin = signinLine(s, o)
  // Main's own wait stands first, as its sign-in line does
  const mains = [...(signin ? [signin] : []), ...now.threads.filter((l) => l.kind === 'main')]
  const threads: BellLine[] = []
  const vague: BellLine[] = []
  for (const l of now.threads) {
    if (l.kind === 'main') continue
    // the agent's own mark comes first, also while its session is stuck
    const since =
      l.row?.kind === 'thread' && l.row.status?.state !== 'needs_you' ? stuckSince(s.workers, l.threadId) : undefined
    // the thread has the button that restarts it; once opened there is nothing left for the bell to say about this wait
    if (since !== undefined) {
      if (!seen(stuckKey(l.threadId), Date.parse(since)))
        threads.push({ ...l, title: `${l.threadName} is stuck`, fact: 'Open it to restart it.' })
    } else if (l.fact === '') {
      const { row: _row, ...line } = l
      vague.push(line)
    } else threads.push(l)
  }
  const lines = [...mains, ...now.unverified, ...now.cards, ...threads].filter(shown)
  const listed = new Set(lines.map((l) => l.key))
  return {
    lines,
    notices: [...failed, ...vague].filter(shown),
    snoozed: now.snoozed.filter((l) => !listed.has(l.key) && shown(l)),
  }
}
