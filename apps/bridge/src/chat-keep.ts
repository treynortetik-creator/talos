// How long this Mac keeps chats (config `chat_keep_days`; null, the default, keeps them for good). Only a number above 0 ever
// deletes, and not in the hour after the setting changes, so a mis-tap can be put back.
import type { BridgeContext } from './context.ts'
import { postSystemNotice } from './context.ts'
import { MEDIA_HOLD_MS } from './media-retention.ts'
import { say } from './owner-words.ts'

const DAY_MS = 86_400_000
const SEEN_KEY = 'chat_keep_seen'
const ENV_KEY = 'chat_keep_env'

type Seen = { days: number | null; changed_at: number }

const setting = (ctx: BridgeContext): number | null => ctx.config.config.chat_keep_days ?? null

/** The setting in days, 0 for "for good". */
export const chatKeepDays = (ctx: BridgeContext): number => setting(ctx) ?? 0

/** The days to delete by now: 0 (delete nothing) while chats are kept for good and until a change is an hour old. */
export function chatPruneDays(ctx: BridgeContext, now: number): number {
  const days = setting(ctx)
  const seen = readSeen(ctx)
  return days !== null && seen?.days === days && now - seen.changed_at >= MEDIA_HOLD_MS ? days : 0
}

/** How long the Mac's copies of files the agent sent, and spoken audio, are kept: as long as the chats they belong to. */
export function copyKeepMs(ctx: BridgeContext, now: number): number {
  return (chatPruneDays(ctx, now) || Number.POSITIVE_INFINITY) * DAY_MS
}

/** A number put in bridge.env (TALOS_APP_HISTORY_DAYS) becomes the setting, once per value: after that, Settings decides. */
export function takeEnvChatDays(ctx: BridgeContext): void {
  const env = ctx.env.historyDays
  if (env === null || ctx.store.kvGet(ENV_KEY) === String(env)) return
  try {
    const days = env > 0 ? env : null
    if (setting(ctx) !== days) ctx.config.update((c) => ({ ...c, chat_keep_days: days }))
    ctx.store.kvSet(ENV_KEY, String(env))
  } catch (e) {
    ctx.log.warn('chat keeping time not taken from bridge.env', { error: (e as Error).message })
  }
}

/** On every poll: a change starts the hour, and the owner is told when it will delete something. */
export function noteChatKeep(ctx: BridgeContext): void {
  const days = setting(ctx)
  if (readSeen(ctx)?.days === days) return
  const now = ctx.clock.now()
  ctx.store.kvSet(SEEN_KEY, JSON.stringify({ days, changed_at: now } satisfies Seen))
  const n = days === null ? 0 : ctx.store.countOld(now, days)
  if (n === 0) return
  const what = `about ${n} older message${n === 1 ? '' : 's'}`
  const text = say({
    mac: `Chats are now kept on your Mac for ${days} days. After an hour, ${what} will be deleted from your Mac and can't be brought back. Change the setting back within the hour to keep them.`,
    linux: `Chats are now kept on this computer for ${days} days. After an hour, ${what} will be deleted from this computer and can't be brought back. Change the setting back within the hour to keep them.`,
  })
  void postSystemNotice(ctx, text).catch((e) =>
    ctx.log.warn('chat keeping notice not posted', { error: (e as Error).message }),
  )
}

function readSeen(ctx: BridgeContext): Seen | undefined {
  try {
    const v = JSON.parse(ctx.store.kvGet(SEEN_KEY) ?? 'null') as Seen | null
    return v && (v.days === null || typeof v.days === 'number') && typeof v.changed_at === 'number' ? v : undefined
  } catch {
    return undefined
  }
}
