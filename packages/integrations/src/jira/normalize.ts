// Jira normalizer for three shapes: a polled issue (with changelog and comments), an Automation rule body, and an admin
// webhook. Every string is cleaned to plain text; the issue link is built from the validated site, never taken on trust.
import type { NormalizedEventT } from '@talos-app/protocol'
import { clean, isRecord, makeEvent, parseJson, toIso } from '../generic/common.ts'
import type { NormalizeConnection, RawDelivery } from '../types.ts'
import { cleanSite, validSite } from './poll.ts'

type Kind = 'jira.assigned' | 'jira.comment' | 'jira.status'
const PRIORITY: Record<Kind, 'high' | 'normal'> = {
  'jira.assigned': 'high',
  'jira.comment': 'normal',
  'jira.status': 'normal',
}

/** The blocks whose parts are one run of text; the parts of any other block stand on lines of their own. */
const TEXT_BLOCKS: ReadonlySet<unknown> = new Set([
  'paragraph',
  'heading',
  'codeBlock',
  'taskItem',
  'decisionItem',
  'caption',
])

/** Atlassian Document Format -> plain text for comment summaries. */
export function adfText(node: unknown, depth = 0): string {
  if (typeof node === 'string') return node
  if (!isRecord(node) || depth > 12) return ''
  if (node.type === 'hardBreak') return ' '
  if (node.type === 'mention') return isRecord(node.attrs) && typeof node.attrs.text === 'string' ? node.attrs.text : ''
  if (typeof node.text === 'string') return node.text
  const kids = Array.isArray(node.content)
    ? node.content.map((c) => adfText(c, depth + 1)).join(TEXT_BLOCKS.has(node.type) ? '' : '\n')
    : ''
  return kids
}

/** The configured Jira site, validated. Empty when it is missing or not a *.atlassian.net host. */
function siteOf(conn: NormalizeConnection): string {
  const s = cleanSite(conn.extra.site)
  return validSite(s) ? s : ''
}

function browse(site: string, key: string): string | undefined {
  return validSite(site) && /^[A-Z][A-Z0-9_]{0,30}-\d{1,9}$/.test(key) ? `https://${site}/browse/${key}` : undefined
}

function polled(raw: RawDelivery, conn: NormalizeConnection, j: Record<string, unknown>): NormalizedEventT[] {
  // Only the relay's own poller reaches here (selected by its header, never by a body key). The link comes from the
  // configured site, not from anything the body says.
  const t = isRecord(j.talos) ? j.talos : {}
  const site = siteOf(conn)
  const me = typeof t.me === 'string' ? t.me : ''
  const since = typeof t.since === 'number' ? t.since : 0
  const issue = isRecord(j.issue) ? j.issue : undefined
  if (!issue || typeof issue.key !== 'string') return []
  const key = clean(issue.key, 40)
  const f = isRecord(issue.fields) ? issue.fields : {}
  const summary = clean(f.summary, 200)
  const url = browse(site, key)
  const out: NormalizedEventT[] = []
  const add = (kind: Kind, who: string, what: string, at: unknown, dedup: string, actorId?: string, body?: string) =>
    out.push(
      makeEvent(conn, 'jira', {
        kind,
        title: `${key} ${summary}`,
        summary: `${what}`,
        ...(body ? { body, fullAt: `Jira, issue ${key}` } : {}),
        url,
        actor: { ...(who ? { name: who } : {}), ...(actorId ? { id: actorId } : {}) },
        ts: toIso(at, raw.receivedAt),
        priority: PRIORITY[kind],
        dedup_key: `jira:${key}:${dedup}`,
      }),
    )
  const histories =
    isRecord(issue.changelog) && Array.isArray(issue.changelog.histories) ? issue.changelog.histories : []
  for (const h of histories) {
    if (!isRecord(h) || Date.parse(String(h.created)) < since) continue
    const author = isRecord(h.author) ? h.author : {}
    if (author.accountId === me) continue // the owner's own change
    const who = clean(author.displayName, 80)
    for (const it of Array.isArray(h.items) ? h.items : []) {
      if (!isRecord(it)) continue
      if (it.field === 'assignee' && it.to === me)
        add(
          'jira.assigned',
          who,
          `${who || 'Someone'} assigned ${key} to you: ${summary}`,
          h.created,
          `cl${clean(h.id, 20)}:assignee`,
          typeof author.accountId === 'string' ? author.accountId : undefined,
        )
      else if (it.field === 'status')
        add(
          'jira.status',
          who,
          `${key} moved from ${clean(it.fromString, 60)} to ${clean(it.toString, 60)}${who ? ` by ${who}` : ''}`,
          h.created,
          `cl${clean(h.id, 20)}:status`,
        )
    }
  }
  const comments = isRecord(f.comment) && Array.isArray(f.comment.comments) ? f.comment.comments : []
  for (const c of comments) {
    if (!isRecord(c) || Date.parse(String(c.created)) < since) continue
    const author = isRecord(c.author) ? c.author : {}
    if (author.accountId === me) continue
    const who = clean(author.displayName, 80)
    add(
      'jira.comment',
      who,
      `${who || 'Someone'} commented on ${key}: ${clean(adfText(c.body), 220)}`,
      c.created,
      `c${clean(c.id, 20)}`,
      typeof author.accountId === 'string' ? author.accountId : undefined,
      `${who || 'Someone'} commented on ${key}: ${adfText(c.body)}`,
    )
  }
  // Assigned to the owner, created inside the window, and no changelog entry told us: a brand-new issue.
  const assignee = isRecord(f.assignee) ? f.assignee : {}
  // The reporter can differ from the creator. Use it only when Jira omits the creator's account ID.
  const reporter = isRecord(f.reporter) ? f.reporter : {}
  const creator =
    isRecord(f.creator) && typeof f.creator.accountId === 'string' && f.creator.accountId ? f.creator : reporter
  if (
    assignee.accountId === me &&
    creator.accountId !== me &&
    Date.parse(String(f.created)) >= since &&
    !out.some((e) => e.kind === 'jira.assigned')
  ) {
    const who = clean(creator.displayName, 80)
    add('jira.assigned', who, `${who || 'Someone'} created ${key} for you: ${summary}`, f.created, 'created')
  }
  return out
}

const KIND_WORDS: Record<string, Kind> = {
  assigned: 'jira.assigned',
  assign: 'jira.assigned',
  comment: 'jira.comment',
  commented: 'jira.comment',
  status: 'jira.status',
  transition: 'jira.status',
  transitioned: 'jira.status',
}

/** Automation rule body. The owner's rule decides the shape; see docs/integrations/jira.md for the one we suggest. */
function automation(raw: RawDelivery, conn: NormalizeConnection, j: Record<string, unknown>): NormalizedEventT[] {
  const issue = isRecord(j.issue) ? j.issue : j
  const key = clean(issue.key ?? j.key, 40)
  const summary = clean(issue.summary ?? j.summary ?? j.title, 200)
  if (!key && !summary) return []
  const kind = KIND_WORDS[String(j.kind ?? j.event ?? '').toLowerCase()] ?? 'jira.status'
  const who = clean(j.initiator ?? j.actor, 80)
  const fullText = j.comment ?? j.text ?? issue.status ?? ''
  const text = clean(fullText, 220)
  const nonce = clean(raw.headers['idempotency-key'] ?? raw.headers['webhook-id'] ?? '', 100) || `${raw.receivedAt}`
  return [
    makeEvent(conn, 'jira', {
      kind,
      title: `${key} ${summary}`.trim(),
      summary: `${who ? `${who}: ` : ''}${text || summary}`,
      ...(kind === 'jira.comment' && text
        ? { body: `${who ? `${who}: ` : ''}${String(fullText)}`, fullAt: `Jira, issue ${key}` }
        : {}),
      url: browse(siteOf(conn), key),
      actor: who ? { name: who } : {},
      ts: toIso(j.updated, raw.receivedAt),
      priority: PRIORITY[kind],
      dedup_key: `jira:auto:${key}:${kind}:${nonce}`,
    }),
  ]
}

/** Admin webhook (`jira:issue_updated`, `comment_created`, …). */
function adminHook(raw: RawDelivery, conn: NormalizeConnection, j: Record<string, unknown>): NormalizedEventT[] {
  const issue = isRecord(j.issue) ? j.issue : undefined
  if (!issue || typeof issue.key !== 'string') return []
  const f = isRecord(issue.fields) ? issue.fields : {}
  const key = clean(issue.key, 40)
  const summary = clean(f.summary, 200)
  const user = isRecord(j.user) ? clean(j.user.displayName, 80) : ''
  const id = clean(raw.headers['x-atlassian-webhook-identifier'], 100) || `${raw.receivedAt}`
  const ev = String(j.webhookEvent ?? '')
  let kind: Kind = 'jira.status'
  let text = `${key} was updated`
  let body: string | undefined
  if (ev === 'comment_deleted') {
    kind = 'jira.comment'
    text = `${user || 'Someone'} deleted a comment`
  } else if ((ev === 'comment_created' || ev === 'comment_updated') && isRecord(j.comment)) {
    kind = 'jira.comment'
    const action = ev === 'comment_created' ? 'commented' : 'edited a comment'
    const said = adfText(j.comment.body)
    text = `${user || 'Someone'} ${action}: ${clean(said, 220)}`
    body = `${user || 'Someone'} ${action}: ${said}`
  } else if (isRecord(j.changelog) && Array.isArray(j.changelog.items)) {
    const items = j.changelog.items.filter(isRecord)
    if (items.some((i) => i.field === 'assignee')) kind = 'jira.assigned'
    text = items.map((i) => `${clean(i.field, 40)}: ${clean(i.toString, 60)}`).join(', ') || text
  }
  return [
    makeEvent(conn, 'jira', {
      kind,
      title: `${key} ${summary}`,
      summary: user && kind !== 'jira.comment' ? `${user} · ${text}` : text,
      ...(body ? { body, fullAt: `Jira, issue ${key}` } : {}),
      url: browse(siteOf(conn), key),
      actor: user ? { name: user } : {},
      ts: toIso(j.timestamp, raw.receivedAt),
      priority: PRIORITY[kind],
      dedup_key: `jira:hook:${id}`,
    }),
  ]
}

export function normalizeJira(raw: RawDelivery, conn: NormalizeConnection): NormalizedEventT[] {
  const j = parseJson(raw)
  if (!isRecord(j)) return []
  if (raw.headers['x-talos-poll'] === 'jira') return polled(raw, conn, j)
  if (typeof j.webhookEvent === 'string') return adminHook(raw, conn, j)
  return automation(raw, conn, j)
}

export function jiraToggle(key: string, enabled: boolean, event: NormalizedEventT): boolean {
  const map: Record<string, string> = { assigned: 'jira.assigned', comments: 'jira.comment', status: 'jira.status' }
  return map[key] === event.kind ? enabled : true
}

/**
 * Spec 7.1 step 2. Polled items (relay header) were already narrowed by JQL. A pushed body is kept only when it names an
 * issue key; once the owner's account id is known (`extra.account_id`), it must also mention it.
 */
export function jiraPrefilter(raw: RawDelivery, conn: NormalizeConnection): boolean {
  if (raw.headers['x-talos-poll'] === 'jira') return true
  const j = parseJson(raw)
  if (!isRecord(j)) return false
  const issue = isRecord(j.issue) ? j.issue : j
  if (typeof (issue.key ?? j.key) !== 'string' || !(issue.key ?? j.key)) return false
  const id = conn.extra.account_id
  return id ? new TextDecoder().decode(raw.rawBody).includes(id) : true
}
