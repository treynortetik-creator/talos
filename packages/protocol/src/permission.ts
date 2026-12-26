// Permission prompts on the phone (docs/CLAUDE-CODE.md C3). Claude Code relays a tool approval prompt to every channel
// that declares `claude/channel/permission`; the bridge turns it into a `kind:'permission'` card and answers with a
// verdict only after a signed PRIMARY/KILL passes the ledger checks.
//
// Binding: the four request fields, verbatim, are the card's payload, so payload_hash covers all of them. The card shows
// input_preview first, as plain text, never cut; "Claude's summary" (the model's own words) comes after it. A tap approves
// (the owner's rule, 2026-11-13): no step-up, whatever the tool. If part of the call is hidden (elided middle,
// unserializable value, a cut, masked values, too long to show whole) or Claude Code is older than the floor, the card keeps
// Allow and says what is not shown. The one card with no Allow is a repeated request id: an answer could reach the wrong
// prompt. permissionCardAllowsPrimary() re-derives all of that from the card itself, so the app and the bridge reach the
// same answer and a card changed on the way never shows Allow for something it does not show.
import { z } from 'zod'
import { jcs, payloadHash, sha256Hex } from './canonical.ts'
import { MAX_CARD_PAYLOAD_BYTES } from './card-edits.ts'
import type { ErrorCodeT } from './errors.ts'
import { INVISIBLE_OR_BIDI } from './invisible-chars.ts'
import { bindingFrom, type CardT } from './models.ts'
import { cleanOpens } from './permission-opens.ts'
import type { CardSeenT } from './permission-seen.ts'

export const PERMISSION_REQUEST_METHOD = 'notifications/claude/channel/permission_request' as const
export const PERMISSION_VERDICT_METHOD = 'notifications/claude/channel/permission' as const
export const PERMISSION_CAPABILITY = 'claude/channel/permission' as const

/** Five lowercase letters a-z without `l` (channels reference). */
export const PermissionRequestId = z.string().regex(/^[a-km-z]{5}$/)

/** Inbound from Claude Code. Unknown params are dropped; only these four are ever bound or shown. */
export const PermissionRequestParams = z.object({
  request_id: PermissionRequestId,
  tool_name: z.string().min(1).max(4096),
  description: z.string().max(262_144),
  input_preview: z.string().max(262_144),
})
export type PermissionRequestT = z.infer<typeof PermissionRequestParams>

export const PermissionVerdictParams = z.strictObject({
  request_id: PermissionRequestId,
  behavior: z.enum(['allow', 'deny']),
})
export type PermissionVerdictT = z.infer<typeof PermissionVerdictParams>

/** A permission card lives as long as its request; Claude Code ignores a verdict for a closed id (C3.2). */
export const PERMISSION_CARD_TTL_S = 604_800

/**
 * Why a permission card asked, when it is KNOWN (the line on the card in Bypass mode, where the owner wonders why anything asked).
 * `your_rule`: the call matches an ask rule in this agent's settings, so Claude Code asks in every mode. Nothing else is here on
 * purpose: Claude Code's channel request and hook input carry no reason, so "Claude Code's own safety check" cannot be told from
 * an org rule, a tool that needs the owner, and the like. No guessing: unknown means no line.
 */
export const PERMISSION_ASKED_WHY_TEXT = {
  your_rule: "Asked because of an ask rule in this agent's settings.",
} as const
export type PermissionAskedWhy = keyof typeof PERMISSION_ASKED_WHY_TEXT

/** The longest note the owner can add to a Deny (characters, after cleaning). It goes into the agent's context, so it is short. */
export const PERMISSION_DENY_NOTE_MAX = 300

/**
 * The owner's Deny note in the one form that is safe to hand to the agent and to JSON: Unicode NFC, every run of whitespace
 * (line breaks and tabs included) one space, control, bidi, zero-width, other invisible characters and lone surrogates removed,
 * trimmed, cut at PERMISSION_DENY_NOTE_MAX characters (by code point). Nothing for a non-string or a note with nothing left. The
 * bridge and the hook each clean again: neither trusts the other's output.
 */
export function cleanDenyNote(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  const folded = text
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .replace(INVISIBLE_OR_BIDI_ALL, '')
    .replace(/\s+/gu, ' ')
    .trim()
  const cut = [...folded].slice(0, PERMISSION_DENY_NOTE_MAX).join('').trim()
  return cut === '' ? undefined : cut
}

/** "Allow for this session": limits on an offer (an offer over any of them is refused whole, never cut). Lengths are in code points. */
export const SESSION_RULES_MAX = 3
export const SESSION_RULE_TOOL_MAX = 64
export const SESSION_RULE_CONTENT_MAX = 160
export type SessionRuleT = { tool: string; content: string }

/**
 * Whether a rule's content names something: at least one literal character (not a blank, `*`, `?`, `:` or `/`) before its first
 * wildcard. Content that is only wildcards (`*`, `**`, `:*`, `* *`, `*:*`) allows the whole tool, so it is never offered; neither are
 * `domain:*` (every site, and a `domain:` prefix is looked past before this check) and path globs such as `//**`. The hook has the
 * same rule (kit/hooks/_talos_common.py `_session_literal`).
 */
export function sessionContentHasLiteral(content: string): boolean {
  const body = content.replace(/^domain:/i, '')
  const wild = body.search(/[*?]/)
  return /[^\s*?:/]/u.test(wild < 0 ? body : body.slice(0, wild))
}

/**
 * What the owner signs when they tap "Allow for this session": the sha256 of the canonical (JCS) list of {content, tool} that the
 * button shows. The bridge and the hook compare it with the rules THEY hold, so a relay that rewrites the words on the way to the phone
 * gets a plain allow, never a rule. The hook has a Python twin (kit/hooks/_talos_common.py `session_rules_hash`); a test makes them agree.
 */
export function sessionRulesHash(rules: readonly SessionRuleT[]): string {
  return `sha256:${sha256Hex(jcs(rules.map((r) => ({ tool: r.tool, content: r.content }))))}`
}

/**
 * The rules Claude Code offered for "Allow for this session", or undefined when the offer must not be shown. It is Claude Code's
 * text, built from the model's own command, so it is untrusted: a rule is shown exactly as it will be granted or the offer is
 * refused whole. Never cut, never cleaned. Refused: not a list of 1 to SESSION_RULES_MAX plain {tool, content} objects (any extra
 * key too), a rule with no content or only wildcards (a whole-tool allow is close to bypass, so it is never one tap), text over a limit (by code
 * point), blank content, and any control, bidi, zero-width, other invisible, gap-padding or lone-surrogate character. The
 * hook runs the same checks (kit/hooks/_talos_common.py `session_offer`) and so does the bridge: neither trusts the other.
 */
export function cleanSessionRules(x: unknown): SessionRuleT[] | undefined {
  if (!Array.isArray(x) || x.length < 1 || x.length > SESSION_RULES_MAX) return undefined
  // built here: the two regular expressions it joins are defined further down this file
  const unsafe = new RegExp(`${INVISIBLE_OR_BIDI.source}|${PERMISSION_EXTRA_MARKED.source}`, 'u')
  const out: SessionRuleT[] = []
  for (const r of x) {
    if (typeof r !== 'object' || r === null || Array.isArray(r)) return undefined
    const keys = Object.keys(r)
    if (keys.length !== 2 || !keys.includes('tool') || !keys.includes('content')) return undefined
    const { tool, content } = r as { tool: unknown; content: unknown }
    if (typeof tool !== 'string' || typeof content !== 'string') return undefined
    if (tool === '' || [...tool].length > SESSION_RULE_TOOL_MAX) return undefined
    if (content.trim() === '' || [...content].length > SESSION_RULE_CONTENT_MAX) return undefined
    if (unsafe.test(tool) || unsafe.test(content)) return undefined
    if (!sessionContentHasLiteral(content)) return undefined
    out.push({ tool, content })
  }
  return out
}

/**
 * The offer a hook carried, if it can be shown as a third choice on that call's card: `cleanSessionRules` accepts it AND every rule is
 * for the call's own tool. The composer uses this to decide whether a card has `session_allow`, and the relay uses it to decide whether
 * a Main-session hook card should win over the channel's card, so the two can never disagree.
 */
export function validSessionOffer(toolName: string, rules: unknown): SessionRuleT[] | undefined {
  const offered = cleanSessionRules(rules)
  return offered?.every((o) => o.tool === toolName) ? offered : undefined
}

/**
 * The note on a card whose request asked not to open on approve (the SDK's `defaultToNo`). It keeps Allow in the app, where Deny comes
 * first and there is no "for this session"; a notification offers no Approve for it (any note but another channel's does that).
 */
export const PERMISSION_DEFAULT_NO_WARNING =
  'Claude Code asks you to look closely at this one, so it is not approved from a notification and Deny comes first.'
/**
 * What the app shows for that note. The note itself stays as it is: an older app, server or Mac compares it word for word
 * (`noteKeepsAllow`, `cardWords`) and would take Allow away.
 */
export const PERMISSION_DEFAULT_NO_TEXT = 'Read this one carefully before you allow it.'

/** The start of the note on a card that does not show all of its call (the parts that are not shown follow). */
export const PERMISSION_HIDDEN_PREFIX = 'Not all of this call is shown: '
/** Kept for older imports: the prefix is the start of every hidden note (permissionHiddenWarning). */
export const PERMISSION_HIDDEN_WARNING = PERMISSION_HIDDEN_PREFIX
/**
 * The one refusal left on a permission card (the owner's rule, 2026-11-13: a tap approves, from anywhere): Claude Code sent
 * an id it had used before, so a verdict from here could answer the wrong prompt.
 */
export const PERMISSION_REPEAT_WARNING =
  "Claude Code used this prompt's id before, so an answer from here could reach the wrong prompt. The prompt is still open at the Mac."
/** The pinned "ends with:" line under every permission card's call. */
export const PERMISSION_TAIL_CHARS = 120
/**
 * A notification can offer Approve only for a call it can show whole: one short visible line. Anything longer (or with a visible
 * line-break glyph) shows Open, which goes to the full-screen approval sheet where the owner scrolls through all of it.
 */
export const PERMISSION_NOTICE_MAX_CHARS = 150
/** Kept for older imports; a too-long card now shows the start of its call, with the hidden note saying so. */
export const PERMISSION_TOO_LONG_BODY = 'This call is too long to show here whole; the start is shown.'
/** The placeholder an older bridge put in a too-long card's body (before 2026-11-13). */
export const LEGACY_TOO_LONG_BODY = 'This call is too long to show here whole. Approve or deny it at the Mac.'

/** Longest input_preview / description a card shows whole (Card.body and CardField.value caps). */
const MAX_SHOWN = 20_000
const TITLE_MAX = 120

export type PermissionHiddenReason = 'elided' | 'unserializable' | 'truncated' | 'too_long' | 'redacted'

/**
 * The oldest Claude Code whose permission relay is safe to approve from (CC-C1-REVIEW F1, channels reference fetched
 * 2026-10-29). Three facts start at 2.1.234: (a) `(value unserializable)` is relayed, and before it no marker is documented,
 * so a hidden value can arrive unflagged; (b) prompts go only to servers registered as channels, while earlier any MCP server
 * that declared the capability received them and could answer; (c) `false` stops counting as a declared capability. Direction
 * overrides and invisible characters are neutralized from 2.1.211, which this floor includes. Below it, or when the bridge
 * can't read the client version, a card never shows Allow.
 */
export const PERMISSION_MIN_CLIENT_VERSION = '2.1.234'
/**
 * One line on the card when another channel loaded in the same session (another channel plugin, say) can also answer the
 * prompt. A note, not a refusal: Allow stays (the owner chose this setup). Only this exact shape is accepted beside Allow.
 */
export const PERMISSION_OTHER_CHANNEL_NOTE = /^[A-Za-z0-9][A-Za-z0-9 ,/_-]{0,78} can also approve this\.$/
export const permissionOtherChannelNote = (names: readonly string[]): string =>
  `${
    names
      .map((n) => n.replace(/[^A-Za-z0-9 _/-]/g, ''))
      .filter(Boolean)
      .join(', ') || 'Another channel'
  } can also approve this.`
export const PERMISSION_OLD_CLIENT_WARNING =
  'This Claude Code is older than 2.1.234, so a hidden part of the call may not be marked. Check it before you allow.'

const HIDDEN_WORDS: Record<PermissionHiddenReason, string> = {
  elided: 'Claude Code shortened part of it (⋯)',
  unserializable: "a value Claude Code couldn't turn into text",
  truncated: 'its end is cut off (…)',
  redacted: 'values Claude Code masked ([REDACTED])',
  too_long: 'it is too long to show whole, so the start is shown',
}
/** The note on a card whose call is not shown whole: what is missing, and that Allow still approves the call itself. */
export const permissionHiddenWarning = (reasons: readonly PermissionHiddenReason[]): string =>
  `${PERMISSION_HIDDEN_PREFIX}${reasons.map((r) => HIDDEN_WORDS[r]).join('; ')}. Allow approves the call as Claude Code holds it.`

export { INVISIBLE_OR_BIDI }

const INVISIBLE_OR_BIDI_ALL = new RegExp(INVISIBLE_OR_BIDI.source, 'gu')

/**
 * Blanks that draw as a gap and so can pad a command: no-break space, U+1680, U+2000 to U+200A, U+202F, U+205F, U+3000. They are
 * marked as `[U+XXXX]` on a PERMISSION card only (`permissionVisibleText`); every other card, and every card push, keeps the
 * shared class above, so an email draft with a no-break space reads as it always did.
 */
export const PERMISSION_EXTRA_MARKED = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/u
const PERMISSION_MARKED_ALL = new RegExp(`${INVISIBLE_OR_BIDI.source}|${PERMISSION_EXTRA_MARKED.source}`, 'gu')

/**
 * Control characters that would otherwise fold into a plain space or vanish, shown as a visible glyph so a multi-line
 * command cannot hide its dangerous part (CC-C1-REVIEW F9).
 */
const CONTROL_GLYPHS: Record<string, string> = { '\n': '⏎', '\r': '␍', '\t': '⇥', '\u2028': '⏎', '\u2029': '⏎' }

/**
 * Shows each such character as a visible glyph (newline `⏎`, return `␍`, tab `⇥`) or `[U+XXXX]` so the owner sees it is
 * there. Identity on clean text.
 */
function markHidden(text: string, re: RegExp): string {
  return text.replace(re, (run) =>
    [...run]
      .map((ch) => {
        const glyph = CONTROL_GLYPHS[ch]
        if (glyph) return glyph
        const cp = ch.codePointAt(0) ?? 0
        return `[U+${cp.toString(16).toUpperCase().padStart(4, '0')}]`
      })
      .join(''),
  )
}

export function visibleText(text: string): string {
  return markHidden(text, INVISIBLE_OR_BIDI_ALL)
}

/** `visibleText` plus the exotic spaces: what a permission card shows (the hook render leaves them to this). */
export function permissionVisibleText(text: string): string {
  return markHidden(text, PERMISSION_MARKED_ALL)
}

/**
 * The last PERMISSION_TAIL_CHARS visible characters of a call, behind an ellipsis when cut, for the line pinned under the call
 * box: even a long call cannot hide its end. `visibleText` makes any hidden character show as [U+XXXX].
 */
export function permissionCallTail(body: string): string {
  const chars = [...permissionVisibleText(body)]
  return chars.length <= PERMISSION_TAIL_CHARS
    ? chars.join('')
    : `\u2026${chars.slice(-PERMISSION_TAIL_CHARS).join('')}`
}

function versionAtLeast(v: string | undefined, floor: string): boolean {
  const m = typeof v === 'string' ? /^(\d+)\.(\d+)\.(\d+)(?:$|[-+ ])/.exec(v.trim()) : null
  const f = /^(\d+)\.(\d+)\.(\d+)$/.exec(floor)
  if (!m || !f) return false
  for (let i = 1; i <= 3; i++) {
    const a = Number(m[i])
    const b = Number(f[i])
    if (a !== b) return a > b
  }
  return true
}
/** True only for a readable Claude Code version at or above PERMISSION_MIN_CLIENT_VERSION. */
export function permissionClientVerified(clientVersion: string | undefined): boolean {
  return versionAtLeast(clientVersion, PERMISSION_MIN_CLIENT_VERSION)
}

/**
 * Why part of the call is not on the card. Fails closed: any `⋯` counts as an elision marker and any trailing `…` on
 * input_preview as the pre-2.1.211 200-unit cut, even if the command really contains one.
 */
export function permissionHiddenReasons(r: PermissionRequestT): PermissionHiddenReason[] {
  const out: PermissionHiddenReason[] = []
  const both = `${r.description}\n${r.input_preview}`
  if (both.includes('⋯')) out.push('elided')
  if (both.includes('(value unserializable)')) out.push('unserializable')
  if (/\u2026\s*$/.test(r.input_preview)) out.push('truncated')
  // The mask also hits key names, so a displayed key may not be the real one (channels reference): a hidden part.
  if (r.description.includes('[REDACTED]') || r.input_preview.includes('[REDACTED]')) out.push('redacted')
  if (
    permissionVisibleText(r.input_preview).length > MAX_SHOWN ||
    permissionVisibleText(r.description).length > MAX_SHOWN ||
    permissionTitle(permissionVisibleText(r.tool_name)).length > TITLE_MAX ||
    new TextEncoder().encode(jcs(bindFields(r))).length > MAX_CARD_PAYLOAD_BYTES
  )
    out.push('too_long')
  return out
}

/**
 * Always `low`, whatever the tool (the owner's rule, 2026-11-13): a tap approves a permission prompt, in the app and from the
 * notification, with no passkey or Face ID. `high` is what asks for a step-up everywhere (relay, app, notification), so a
 * permission card never carries it. Cards that send as him, spend or delete keep their own risk; this is tool permission only.
 */
export function permissionRisk(_toolName: string): 'low' | 'high' {
  return 'low'
}

export function permissionTitle(toolName: string): string {
  return `Allow ${toolName}?`
}

function bindFields(r: PermissionRequestT): PermissionRequestT {
  return {
    request_id: r.request_id,
    tool_name: r.tool_name,
    description: r.description,
    input_preview: r.input_preview,
  }
}

export type ComposePermissionCardInput = {
  request: PermissionRequestT
  card_id: string
  thread_id: string
  now: number
  /**
   * How long the card stays open, in ms. Default PERMISSION_CARD_TTL_S (a channel card). A hook card is closed by the bridge's
   * own backstop much sooner, so it passes that time here and its "Expires" line tells the truth.
   */
  ttl_ms?: number
  /** The bridge already saw this request id in this session (Claude Code drops channel verdicts for it). */
  repeated?: boolean
  /**
   * Claude Code's version from the MCP handshake (`initialize` clientInfo.version). Missing, unreadable or below
   * PERMISSION_MIN_CLIENT_VERSION: the card keeps Allow with a note (PERMISSION_OLD_CLIENT_WARNING).
   */
  client_version?: string
  /** Names of other loaded channels that can also answer a permission prompt; adds a one-line note, keeps Allow. */
  other_channels?: readonly string[]
  /** An explainer is on: the card starts with `explain: pending` and the explanation follows as a card.update. */
  explain?: boolean
  /** What Talos itself saw in the call (permission-seen.ts). */
  seen?: CardSeenT
  /** The prompt came through the PermissionRequest hook, whose deny answer can carry the owner's note: the card offers "Deny with a note". */
  deny_note?: boolean
  /** The request asked not to open on approve (an SDK thread's `defaultToNo`): the card carries PERMISSION_DEFAULT_NO_WARNING. */
  default_no?: boolean
  /** Why Claude Code asked, only when the bridge could prove it (PERMISSION_ASKED_WHY_TEXT); unset otherwise. */
  asked_why?: PermissionAskedWhy
  /**
   * The hook's request carried a rule Claude Code offered ("Allow for this session"): the card offers a third choice. Kept only when
   * `cleanSessionRules` accepts it and every rule is for this call's own tool; otherwise the card is as it always was.
   */
  session_allow?: { rules: unknown }
  /** What a yes opens for this one call (permission-opens.ts). What cannot be shown whole makes no card: this throws. */
  opens?: unknown
}

/** The title the composer writes for a tool name (hidden characters shown as markers; a very long name gets a fixed title). */
function shownTitle(toolName: string): string {
  const t = permissionTitle(permissionVisibleText(toolName))
  return t.length <= TITLE_MAX ? t : 'Allow a tool call?'
}

/** Builds the pending card. Pure: the caller writes it to the ledger before sending `card.create`. */
export function composePermissionCard(input: ComposePermissionCardInput): CardT {
  const r = PermissionRequestParams.parse(input.request)
  const hidden = permissionHiddenReasons(r)
  const tooLong = hidden.includes('too_long')
  const opens = input.opens === undefined ? undefined : cleanOpens(input.opens)
  if (input.opens !== undefined && (!opens || hidden.length > 0)) throw new Error('what a yes opens cannot be shown')
  const card: CardT = {
    id: input.card_id,
    thread_id: input.thread_id,
    kind: 'permission',
    title: shownTitle(r.tool_name),
    destination: [],
    // Invisible and bidi characters are shown as [U+XXXX] and the card stays Allow-able: the owner sees every character.
    // Too long to show whole: the start of it, with the hidden note saying so.
    // (cut by code point: a cut inside a surrogate pair would leave a lone surrogate, which the canonical JSON refuses)
    body: tooLong
      ? [...permissionVisibleText(r.input_preview)].slice(0, MAX_SHOWN).join('')
      : permissionVisibleText(r.input_preview),
    body_format: 'plain',
    fields: tooLong
      ? []
      : [
          {
            key: 'summary',
            label: "Claude's summary",
            value: permissionVisibleText(r.description),
            editable: false,
            multiline: true,
          },
        ],
    attachments: [],
    primary_label: 'Allow',
    kill_label: 'Deny',
    allow_edit: false,
    allow_revise: false,
    risk: permissionRisk(r.tool_name),
    origin: 'background',
    // Too long to bind whole: the payload carries the id; the bridge keeps its own copy of the call and answers that one.
    payload: tooLong ? { request_id: r.request_id, oversize: true } : { ...bindFields(r), ...(opens ? { opens } : {}) },
    payload_hash: `sha256:${'0'.repeat(64)}`,
    state: 'pending',
    created_at: new Date(input.now).toISOString(),
    expires_at: new Date(input.now + (input.ttl_ms ?? PERMISSION_CARD_TTL_S * 1000)).toISOString(),
  }
  // Beside the card, outside the binding: bindingFrom() does not pick it, so the hash below is the same with or without it.
  if (input.explain) card.explain = { status: 'pending' }
  if (input.seen) card.seen = input.seen
  // Same: beside the card, outside the binding, so the hash below is the same with or without it
  if (input.deny_note) card.deny_note = true
  // Same, and kept whatever note the card ends up with: a hidden or redacted call must not lose the caution
  if (input.default_no) card.default_no = true
  // Same: beside the card, outside the binding. Only a clean offer for this call's own tool.
  const offered = input.session_allow ? validSessionOffer(r.tool_name, input.session_allow.rules) : undefined
  if (offered) card.session_allow = { rules: offered }
  if (input.asked_why) card.asked_why = input.asked_why
  // the one refusal first; then what is not shown, or an older Claude Code: notes, Allow stays
  if (input.repeated) card.warning = PERMISSION_REPEAT_WARNING
  else if (hidden.length > 0) card.warning = permissionHiddenWarning(hidden)
  else if (!permissionClientVerified(input.client_version)) card.warning = PERMISSION_OLD_CLIENT_WARNING
  else if (input.default_no) card.warning = PERMISSION_DEFAULT_NO_WARNING
  else if (input.other_channels && input.other_channels.length > 0)
    card.warning = permissionOtherChannelNote(input.other_channels)
  card.payload_hash = payloadHash(bindingFrom(card))
  return card
}

const BOUND_KEYS = ['description', 'input_preview', 'request_id', 'tool_name']

/** The bound request, if the payload is exactly the four fields in the documented format, and what a yes opens where there is that. */
export function permissionRequestOf(card: Pick<CardT, 'kind' | 'payload'>): PermissionRequestT | null {
  if (card.kind !== 'permission') return null
  const all = card.payload
  if (typeof all !== 'object' || all === null || Array.isArray(all)) return null
  const { opens, ...p } = all as Record<string, unknown>
  if ('opens' in all && !cleanOpens(opens)) return null
  if (Object.keys(p).sort().join(',') !== BOUND_KEYS.join(',')) return null
  const r = PermissionRequestParams.safeParse(p)
  return r.success ? r.data : null
}

/**
 * True when the card is exactly what composePermissionCard() renders for its bound call (or, too long to bind, its id with
 * the too-long note), with only a note that keeps Allow: another channel, an older Claude Code, or what part is not shown.
 * False for a repeated id. The app shows Allow iff this is true; the bridge sends `allow` iff this is true for its ledger copy.
 */
export type PermissionAllowView = Pick<
  CardT,
  | 'kind'
  | 'payload'
  | 'state'
  | 'title'
  | 'summary'
  | 'risk'
  | 'body'
  | 'body_format'
  | 'fields'
  | 'allow_edit'
  | 'allow_revise'
  | 'warning'
  | 'destination'
  | 'primary_label'
> & {
  /** Only the count matters here, so a ledger binding (which keeps fewer attachment keys) fits. */
  attachments: readonly unknown[]
}

/** A note that keeps Allow: another channel, an older Claude Code, or what part of the call is not shown. */
const noteKeepsAllow = (w: string | undefined, hidden: readonly PermissionHiddenReason[]): boolean =>
  w === undefined
    ? hidden.length === 0
    : hidden.length > 0
      ? w === permissionHiddenWarning(hidden)
      : PERMISSION_OTHER_CHANNEL_NOTE.test(w) ||
        w === PERMISSION_OLD_CLIENT_WARNING ||
        w === PERMISSION_DEFAULT_NO_WARNING

export function permissionCardAllowsPrimary(card: PermissionAllowView): boolean {
  try {
    if (card.state !== 'pending') return false
    if (card.warning === PERMISSION_REPEAT_WARNING) return false
    // too long to bind whole: the payload is the id; the note must say what is not shown, and nothing else may be on it
    const p = card.payload as Record<string, unknown> | null
    if (card.kind === 'permission' && p && typeof p === 'object' && p.oversize === true) {
      return (
        Object.keys(p).sort().join(',') === 'oversize,request_id' &&
        PermissionRequestId.safeParse(p.request_id).success &&
        typeof card.warning === 'string' &&
        card.warning.startsWith(PERMISSION_HIDDEN_PREFIX) &&
        card.warning.includes(HIDDEN_WORDS.too_long) &&
        (card.risk === 'low' || card.risk === 'high') &&
        card.summary === undefined &&
        card.body_format === 'plain' &&
        card.fields.length === 0 &&
        card.allow_edit === false &&
        card.allow_revise === false &&
        card.attachments.length === 0 &&
        card.destination.length === 0 &&
        card.primary_label === 'Allow'
      )
    }
    const r = permissionRequestOf(card)
    if (!r) return false
    const hidden = permissionHiddenReasons(r)
    const f = card.fields
    return (
      card.title === shownTitle(r.tool_name) &&
      card.summary === undefined &&
      // either risk: it never changes what the card shows, and an older bridge's cards still say `high` (they then ask for a step-up)
      (card.risk === 'low' || card.risk === 'high') &&
      card.body === permissionVisibleText(r.input_preview) &&
      card.body_format === 'plain' &&
      f.length === 1 &&
      f[0]?.key === 'summary' &&
      f[0]?.label === "Claude's summary" &&
      f[0]?.value === permissionVisibleText(r.description) &&
      f[0]?.editable === false &&
      card.allow_edit === false &&
      card.allow_revise === false &&
      noteKeepsAllow(card.warning, hidden) &&
      card.attachments.length === 0 &&
      card.destination.length === 0 &&
      card.primary_label === 'Allow'
    )
  } catch {
    return false
  }
}

export type PermissionVerdictResult = { ok: true; verdict: PermissionVerdictT } | { ok: false; code: ErrorCodeT }

/**
 * The verdict for a resolved permission card, after the SPEC 4.5 ledger checks passed. Pass the card as it was
 * composed (state `pending`, the full CardT kept beside the ledger binding), not the row after resolve marked it
 * `resolved`: permissionCardAllowsPrimary() only accepts a pending card. `isOpen` is the bridge's set of
 * open request ids (OpenPermissionIds); the caller closes the id after sending. KILL is always a deny; PRIMARY is an
 * allow only on a card that permissionCardAllowsPrimary() accepts.
 */
export function permissionVerdictFor(
  card: CardT,
  action: 'primary' | 'kill' | 'revise',
  isOpen: (requestId: string) => boolean,
): PermissionVerdictResult {
  if (card.kind !== 'permission') return { ok: false, code: 'bad_frame' }
  const p = card.payload as { request_id?: unknown } | undefined
  const id = PermissionRequestId.safeParse(p?.request_id)
  if (!id.success) return { ok: false, code: 'bad_frame' }
  if (action === 'revise') return { ok: false, code: 'card_edit_forbidden' }
  if (!isOpen(id.data)) return { ok: false, code: 'permission_closed' }
  if (action === 'kill') return { ok: true, verdict: { request_id: id.data, behavior: 'deny' } }
  if (!permissionCardAllowsPrimary(card)) return { ok: false, code: 'permission_hidden' }
  return { ok: true, verdict: { request_id: id.data, behavior: 'allow' } }
}

/**
 * The bridge's set of open request ids (C3.3). An id opens once; a repeat poisons it for the rest of the session
 * (Claude Code drops every channel verdict for a repeated id). One verdict closes it.
 */
export class OpenPermissionIds {
  private open = new Set<string>()
  private seen = new Set<string>()
  /** Returns whether the id was already seen in this session (the card then gets no Allow). */
  add(requestId: string): { repeated: boolean } {
    if (this.seen.has(requestId)) {
      this.open.delete(requestId)
      return { repeated: true }
    }
    this.seen.add(requestId)
    this.open.add(requestId)
    return { repeated: false }
  }
  /**
   * Opens an id again for the SAME prompt: the bridge took its card away (a hook's card replaced it) and the hook ended with no
   * answer, so the prompt is still open at Claude Code and its card must come back. Not a repeat: a second prompt with this id
   * afterwards still is.
   */
  reopen(requestId: string): void {
    this.seen.add(requestId)
    this.open.add(requestId)
  }
  isOpen = (requestId: string): boolean => this.open.has(requestId)
  /** True once the id was opened in this session, open or not (a minted id must never reuse one Claude Code could send). */
  hasSeen(requestId: string): boolean {
    return this.seen.has(requestId)
  }
  close(requestId: string): void {
    this.open.delete(requestId)
  }
  get size(): number {
    return this.open.size
  }
}
