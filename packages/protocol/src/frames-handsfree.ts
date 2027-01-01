// Hands-free (try-out): the owner talks, an OpenAI live session does the talking and the chosen chat's agent does the thinking.
// Sound goes straight from the page to OpenAI. The key stays on the Mac: the Mac asks OpenAI for a short-lived pass, hands that to
// the page, and joins the same session itself (bridge src/handsfree/). A signed read like voice.local: the relay passes it to the Mac
// and the answer back to the asking socket and keeps nothing. What the owner says is no part of these frames: the page signs it as an
// ordinary `message`. Nothing here can answer a card. Split out of frames.ts, which re-exports the frames.
import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { MsgId, ThreadId, Ulid } from './ids.ts'

/** The relay carries hands-free requests. The Mac must also answer status before the switch appears. */
export const HANDSFREE_FEATURE = 'handsfree/1'
/** The one page that may use the microphone (csp.ts, the relay's Permissions-Policy, the service worker, the Mac app's window). */
export const HANDSFREE_PATH = '/hands-free'
export const isHandsfreePath = (path: string): boolean => path === HANDSFREE_PATH
/** How long the Mac holds a `next` open when it has no news. Under the relay's 30 s for an answer. */
export const HANDSFREE_NEXT_MS = 20_000
export const HANDSFREE_CAPS_USD = [5, 10, 20, 50, 100] as const
export const HANDSFREE_CAP_DEFAULT_USD = 20

export const HandsfreeSessionId = z.string().regex(/^hf_[0-9A-Z]{26}$/)

export const HandsfreeFrame = ownerFrame('handsfree', {
  request_id: Ulid,
  /**
   * `status` looks; `set` saves the switch or the monthly cap; `ask_key` puts the private card for the key in the main chat.
   * `start` asks for a pass (`session_id` = go on with that conversation after a lost line), `joined` names the call the page opened
   * with it, `chat` says which chat is open now, `offer` answers "Want to hear it?", `wait` holds answers back, `missed` = words that could not be written down, `next` waits for news, `stop` ends it.
   */
  action: z.enum(['status', 'set', 'ask_key', 'start', 'joined', 'chat', 'offer', 'wait', 'missed', 'next', 'stop']),
  enabled: z.boolean().optional(),
  cap_usd: z.number().int().min(1).max(1000).optional(),
  session_id: HandsfreeSessionId.optional(),
  /** OpenAI's id of the call, from the answer to the page's own offer. */
  call_id: z
    .string()
    .regex(/^rtc_[\w-]{1,120}$/)
    .optional(),
  thread_id: ThreadId.optional(),
  yes: z.boolean().optional(),
  /** On reconnect, answer ids played by this device. A sideband playback event alone cannot prove the phone heard it. */
  heard: z.array(MsgId).max(24).optional(),
  /** For `next`: the number of the last news the page has. */
  after: z.number().int().min(0).optional(),
})

export type HandsfreeRequest = Omit<
  z.infer<typeof HandsfreeFrame>,
  'v' | 'type' | 'ts' | 'id' | 'relay' | 'device_id' | 'osig' | 'request_id'
>

/** What the page is told while a session runs. `type` is an open string: a page skips news it does not know. */
export const HandsfreeNews = z.object({
  n: z.number().int().min(1),
  /** `offer`: another chat has an answer (`thread_id`); `offer_done`: the question is gone; `card`: the accepted answer is a card in `thread_id`; `renew`: open a fresh session now, quietly; `ended`: over (`why`). */
  type: z.string().min(1).max(20),
  thread_id: ThreadId.optional(),
  why: z.string().max(20).optional(),
})
export type HandsfreeNewsT = z.infer<typeof HandsfreeNews>

export const HandsfreeResultFrame = frame('handsfree.result', {
  request_id: Ulid,
  enabled: z.boolean(),
  has_key: z.boolean(),
  /** This month: minutes talked and the estimated cost. */
  minutes: z.number().min(0),
  usd: z.number().min(0),
  cap_usd: z.number().min(0),
  session_id: HandsfreeSessionId.optional(),
  /** The short-lived pass for the page's own call to OpenAI. Never the key. */
  pass: z
    .string()
    .regex(/^ek_[\w.-]{1,512}$/)
    .optional(),
  news: z.array(HandsfreeNews).max(50).optional(),
  /** Why a `start` did not start: `off`, `no_key`, `cap`, `refused` (OpenAI said no to the key), `failed`. An open string. */
  problem: z.string().max(20).optional(),
})

const plain = (s: string): string =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

/**
 * The chat the owner means by a spoken name: the exact name first ("trip", also said as "my trip chat"), else the only chat whose name
 * holds what was said. Undefined when none or more than one fits: then nothing is switched and Talos asks.
 */
export function chatNamed<T extends { name: string }>(said: string, chats: readonly T[]): T | undefined {
  const full = plain(said)
  const short = full
    .replace(/^(?:(?:to|the|my|chat|thread) )+/, '')
    .replace(/ (?:chat|thread)$/, '')
    .trim()
  if (!short) return undefined
  for (const want of new Set([full, short])) {
    const same = chats.filter((c) => plain(c.name) === want)
    if (same.length === 1) return same[0]
  }
  const some = chats.filter((c) => ` ${plain(c.name)} `.includes(` ${short} `))
  return some.length === 1 ? some[0] : undefined
}
