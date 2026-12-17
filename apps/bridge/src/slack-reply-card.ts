// The approval card of a Slack reply (#1812): kind `message` (so every old bundle renders it), risk high, told apart by the payload key
// `slack_send`, an OBJECT written only by the bridge. The key is in the protocol's list of bridge payload keys, so the generic `message`
// Always allow never covers it and an agent's own card cannot carry it.
import { type CardBinding, ConnId, EventId, SlackTs } from '@talos-app/protocol'
import { z } from 'zod'

export const SlackSendMark = z.object({
  connection: ConnId,
  channel: z.string().regex(/^[CDG][A-Z0-9]{2,20}$/),
  thread_ts: SlackTs.optional(),
  event_id: EventId,
})
export type SlackSendMarkT = z.infer<typeof SlackSendMark>

/** How long the card stays on the owner's screen. */
export const SLACK_CARD_EXPIRY_MS = 24 * 3600_000

export const SLACK_CARD_TEXT = {
  primary: 'Send reply',
  kill: "Don't send",
  switchHint: "Turn on 'Let my agent reply in Slack without asking' in this connection's settings to skip this card.",
  killed: 'Not sent: you chose not to send it.',
  restarted: 'Not sent: the bridge restarted before sending.',
  mayNot: 'It may not have been sent: the bridge restarted while sending. Check Slack before sending it again.',
  unreadable: 'Not sent: the card could not be read.',
  gone: 'Not sent: that Slack message can no longer be answered.',
} as const

/** A card of this send: kind `message` whose bound payload has a non-null object `slack_send` (model: isPeerAddressCard). */
export function isSlackSendCard(binding: Pick<CardBinding, 'kind' | 'payload'>): boolean {
  if (binding.kind !== 'message') return false
  const p = binding.payload as Record<string, unknown> | null | undefined
  return typeof p === 'object' && p !== null && typeof p.slack_send === 'object' && p.slack_send !== null
}

/** The bound mark of a send card, or undefined when it does not read. */
export function sendMarkOf(binding: Pick<CardBinding, 'payload'>): SlackSendMarkT | undefined {
  const p = binding.payload as { slack_send?: unknown } | null | undefined
  const r = SlackSendMark.safeParse(p?.slack_send)
  return r.success ? r.data : undefined
}

/** "DM `D0…`", "thread `1700…` in channel `C0…`" or "channel `C0…`". */
export function whereText(channel: string, threadTs: string | undefined): string {
  if (channel.startsWith('D')) return `DM \`${channel}\``
  return threadTs ? `thread \`${threadTs}\` in channel \`${channel}\`` : `channel \`${channel}\``
}
