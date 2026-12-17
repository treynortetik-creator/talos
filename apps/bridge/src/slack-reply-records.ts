// Reply records (#1812): which Slack bot events can be answered, and where. The relay puts a `reply_to` on a bot DM, group DM or mention;
// the bridge keeps it, under the event's id, so `slack_reply` can name the event and never a channel. An agent therefore cannot post
// anywhere but where the bot was addressed. Kept seven days, at most 2,000, the oldest going first.
import { EventId, ReplyTo, type ReplyToT } from '@talos-app/protocol'
import { z } from 'zod'
import type { HistoryStore } from './history-store.ts'

export const REPLY_PREFIX = 'slack-reply/'
export const REPLY_TTL_MS = 7 * 24 * 3600_000
export const REPLY_MAX = 2000
/** Expired records are looked for at most this often (and always when over the cap): a write is otherwise one insert. */
const SWEEP_EVERY_MS = 3600_000
const SWEEP_KEY = 'slack-reply-sweep'

export const BOT_EVENT_KINDS = ['slack.bot_dm', 'slack.bot_mpim', 'slack.bot_mention'] as const
export const replyKey = (eventId: string): string => `${REPLY_PREFIX}${eventId}`

export type ReplyRecord = {
  connection: string
  /** The thread the event resolved to on this bridge (not the one the relay named). */
  thread: string
  kind: (typeof BOT_EVENT_KINDS)[number]
  reply_to: ReplyToT
  received_at: number
}

const Stored = z.object({
  connection: z.string(),
  thread: z.string(),
  kind: z.enum(BOT_EVENT_KINDS),
  reply_to: ReplyTo,
  received_at: z.number(),
})

type Kv = Pick<HistoryStore, 'kvGet' | 'kvSet' | 'kvDelete' | 'kvKeys'>

/** A bot DM is answered in a D channel and nowhere else: the relay checks it, and so does every read and write here. */
const shapeOk = (kind: string, channel: string) => kind !== 'slack.bot_dm' || channel.startsWith('D')

function read(raw: string | undefined): ReplyRecord | undefined {
  if (raw === undefined) return undefined
  try {
    const v = Stored.safeParse(JSON.parse(raw))
    return v.success && shapeOk(v.data.kind, v.data.reply_to.channel) ? v.data : undefined
  } catch {
    return undefined
  }
}

/** Keeps the record of a Slack bot event. False when the event is not one (another source or kind, no reply_to, a DM outside a D channel). */
export function saveReplyRecord(
  kv: Kv,
  now: number,
  e: { id: string; source: string; connection: string; kind: string; reply_to?: ReplyToT | undefined },
  thread: string,
): boolean {
  if (e.source !== 'slack' || !(BOT_EVENT_KINDS as readonly string[]).includes(e.kind) || !e.reply_to) return false
  if (!EventId.safeParse(e.id).success || !shapeOk(e.kind, e.reply_to.channel)) return false
  const key = replyKey(e.id)
  // a redelivery keeps its first time: replaying an event never gives it a longer life
  const had = read(kv.kvGet(key))
  const record: ReplyRecord = {
    connection: e.connection,
    thread,
    kind: e.kind as ReplyRecord['kind'],
    reply_to: e.reply_to,
    received_at: had?.received_at ?? now,
  }
  kv.kvSet(key, JSON.stringify(record))
  prune(kv, now)
  return true
}

function prune(kv: Kv, now: number) {
  const keys = kv.kvKeys(REPLY_PREFIX)
  const last = Number(kv.kvGet(SWEEP_KEY))
  const due = !Number.isFinite(last) || now - last >= SWEEP_EVERY_MS || now < last
  if (keys.length <= REPLY_MAX && !due) return
  kv.kvSet(SWEEP_KEY, String(now))
  const live: Array<{ key: string; at: number }> = []
  for (const key of keys) {
    const r = read(kv.kvGet(key))
    if (!r || now - r.received_at >= REPLY_TTL_MS) kv.kvDelete(key)
    else live.push({ key, at: r.received_at })
  }
  if (live.length <= REPLY_MAX) return
  live.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1))
  for (const x of live.slice(0, live.length - REPLY_MAX)) kv.kvDelete(x.key)
}

export type Found = { ok: true; record: ReplyRecord } | { ok: false; why: 'missing' | 'expired' }

export function findReplyRecord(kv: Kv, now: number, eventId: string): Found {
  if (!EventId.safeParse(eventId).success) return { ok: false, why: 'missing' }
  const key = replyKey(eventId)
  const record = read(kv.kvGet(key))
  if (!record) return { ok: false, why: 'missing' }
  if (now - record.received_at >= REPLY_TTL_MS) {
    kv.kvDelete(key)
    return { ok: false, why: 'expired' }
  }
  return { ok: true, record }
}
