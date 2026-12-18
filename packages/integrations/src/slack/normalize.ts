// Slack message -> NormalizedEvent. Text is Slack mrkdwn: tokens are turned into plain words, everything else stays plain
// text (the bridge wraps it as untrusted). Names are not resolved: nothing here calls the Slack API.
import type { NormalizedEventT, ReplyToT } from '@talos-app/protocol'
import { clean, makeEvent, toIso } from '../generic/common.ts'
import type { NormalizeConnection, RawDelivery } from '../types.ts'
import { parseSlackMessage, type SlackMessage, slackKind } from './events.ts'

/** `<@U1>` -> `@U1`, `<#C1|general>` -> `#general`, `<https://x|label>` -> `label`, `<!here>` -> `@here`, `<!date^…|Feb 18>` -> `Feb 18`, entities decoded. */
export function plainSlackText(text: string): string {
  return text
    .replace(/<@([A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, name?: string) => `@${name || id}`)
    .replace(/<#([A-Z0-9]+)\|([^>]*)>/g, (_m, id: string, name: string) => `#${name || id}`)
    .replace(/<#([A-Z0-9]+)>/g, '#$1')
    .replace(/<!subteam\^[A-Z0-9]+\|([^>]*)>/g, '$1')
    .replace(/<!date\^[^>|]*\|([^>]*)>/g, '$1')
    .replace(/<!([a-z]+)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<(?:https?:|mailto:)[^|>]*\|([^>]*)>/g, '$1')
    .replace(/<((?:https?:|mailto:)[^>]*)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

const TITLE: Record<string, (who: string) => string> = {
  'slack.dm': (who) => `Direct message from ${who}`,
  'slack.mpim': (who) => `Group message from ${who}`,
  'slack.mention': (who) => `${who} mentioned you`,
  'slack.bot_dm': (who) => `Direct message to the bot from ${who}`,
  'slack.bot_mpim': (who) => `Group message to the bot from ${who}`,
  'slack.bot_mention': (who) => `${who} mentioned the bot`,
}

const CHANNEL = /^[CDG][A-Z0-9]{2,20}$/
const SLACK_TS = /^\d{10}\.\d{6}$/
const TEAM = /^T[A-Z0-9]{2,20}$/
const BOT_USER = /^[UW][A-Z0-9]{2,20}$/

/**
 * Where a reply to a bot event goes (#1812). A message in a thread keeps its thread; a channel mention that is not in
 * one starts a thread on its own ts; a DM or group DM that is not in one gets none. Any piece that does not look right
 * leaves the whole field out: the event is still delivered, it just cannot be replied to.
 */
function replyTarget(kind: string, m: SlackMessage): ReplyToT | undefined {
  if (
    !CHANNEL.test(m.channel) ||
    !SLACK_TS.test(m.ts) ||
    !TEAM.test(m.botAuthTeam || m.teamId) ||
    !BOT_USER.test(m.botAuth)
  )
    return undefined
  if (kind === 'slack.bot_dm' && !m.channel.startsWith('D')) return undefined
  let threadTs: string | undefined
  if (m.threadTs) {
    if (!SLACK_TS.test(m.threadTs)) return undefined
    threadTs = m.threadTs
  } else if (kind === 'slack.bot_mention') threadTs = m.ts
  return {
    channel: m.channel,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    ts: m.ts,
    team_id: m.botAuthTeam || m.teamId,
    bot_user_id: m.botAuth,
  }
}

const BOT_KINDS = new Set(['slack.bot_dm', 'slack.bot_mpim', 'slack.bot_mention'])

export function normalizeSlack(raw: RawDelivery, conn: NormalizeConnection): NormalizedEventT[] {
  const m = parseSlackMessage(raw, conn)
  if (!m) return []
  const kind = slackKind(m, conn)
  if (!kind) return []
  const plain = plainSlackText(m.text)
  const body = clean(plain, 1000)
  const who = m.user ? `@${m.user}` : 'Someone'
  const tsSeconds = Number(m.ts.split('.')[0])
  const link =
    m.teamId && /^[A-Z0-9]+$/.test(m.channel) && /^[A-Z0-9]+$/.test(m.teamId)
      ? `https://app.slack.com/client/${m.teamId}/${m.channel}`
      : undefined
  const reply = BOT_KINDS.has(kind) ? replyTarget(kind, m) : undefined
  const event = makeEvent(conn, 'slack', {
    kind,
    title: TITLE[kind]?.(who) ?? `${who} sent a message`,
    summary: body ? `${who}: ${body}` : `${who} sent a message`,
    // the whole message for the agent (#2060); the summary above is the short line the apps list
    ...(body ? { body: `${who}: ${plain}`, fullAt: `Slack, channel ${m.channel}, ts ${m.ts}` } : {}),
    url: link,
    actor: m.user ? { id: m.user } : {},
    ts: toIso(Number.isFinite(tsSeconds) ? tsSeconds : undefined, raw.receivedAt),
    priority: 'high',
    dedup_key: `slack:${m.eventId || `${m.channel}:${m.ts}`}`,
  })
  return [reply ? { ...event, reply_to: reply } : event]
}

const KINDS_FOR: Record<string, readonly string[]> = {
  dms: ['slack.dm', 'slack.bot_dm'],
  group_dms: ['slack.mpim', 'slack.bot_mpim'],
  mentions: ['slack.mention', 'slack.bot_mention'],
}

/** Toggle keys are the setup filters: dms, group_dms, mentions. Each covers the owner's kind and the bot's. */
export function slackToggle(key: string, enabled: boolean, event: NormalizedEventT): boolean {
  return KINDS_FOR[key]?.includes(event.kind) ? enabled : true
}
