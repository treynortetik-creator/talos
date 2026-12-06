// The scrub a recorded SDK message goes through before it is written as a replay fixture (scripts/record-sdk-fixture.ts). Pure: no files,
// no clock. It takes out what ties a recording to one machine, one run or one login (home paths, the temp folder, session and request
// ids, uuids, times, mail addresses, tokens and keys) and leaves the model's own words, the numbers and the shape untouched.
// The same id always becomes the same placeholder within one recording (a tool call and its result still pair up), and different ids
// stay different. Placeholders are stable across runs: counted in order of first sight.

import { homedir, userInfo } from 'node:os'

/** What a home folder becomes (any /home/<name> or /Users/<name>). */
export const SCRUB_HOME = '/home/alex'
/** What the running machine's user name becomes. */
export const SCRUB_USER = 'alex'
/** What the recorder's throwaway working folder becomes. */
export const SCRUB_CWD = '/tmp/example-cwd'
/** What a token or key becomes. */
export const SCRUB_SECRET = '<redacted>'
export const SCRUB_TIME = '2026-01-01T00:00:00.000Z'
export const SCRUB_EMAIL = 'user@example.com'

export type ScrubState = {
  /** The working folder the recording ran in (and its resolved form): each becomes SCRUB_CWD. */
  cwds: string[]
  /** The running machine's home folder and user name (read from the system unless given): they become SCRUB_HOME and the stand-in name. */
  home: string
  user: string
  ids: Map<string, string>
}

/** One state per recording: pass the same one for every message so equal ids stay equal. */
export function newScrubState(o: { cwds?: string[]; home?: string; user?: string } = {}): ScrubState {
  return {
    cwds: (o.cwds ?? []).filter((c) => c.length > 1),
    home: o.home ?? homedir(),
    user: o.user ?? userInfo().username,
    ids: new Map(),
  }
}

/** A folder path as Claude names project folders: every character that is not a letter or digit becomes a dash. */
const dashed = (p: string) => p.replace(/[^A-Za-z0-9]/g, '-')

/** A name or word does not start in the middle of another word; a `\n`, `\r` or `\t` escape written out in JSON text counts as a break (`\nsk-...`). */
const B = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))`
const rx = (src: string, flags = 'g') => new RegExp(src.replaceAll('<B>', B), flags)

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const PREFIXED_ID = /\b(req|msg|toolu|srvtoolu)_[A-Za-z0-9]{6,}\b/g
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g
const HOME_PATH = /\/(?:home|Users)\/[^/\s"'`:\\]+/g
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
const SECRETS = [
  rx('<B>sk-[A-Za-z0-9_-]{8,}'),
  rx('<B>Bearer\\s+[A-Za-z0-9._~+/=-]{8,}'),
  rx('<B>(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}'),
  rx('<B>github_pat_[A-Za-z0-9_]{20,}'),
  rx('<B>xox[abprs]-[A-Za-z0-9-]{6,}'),
  rx('<B>(?:AKIA|ASIA)[0-9A-Z]{16}\\b'),
  rx('<B>glpat-[A-Za-z0-9_-]{20,}'),
  rx('<B>npm_[A-Za-z0-9]{30,}'),
  rx('<B>hf_[A-Za-z0-9]{30,}'),
  rx('<B>(?:sk|rk|pk)_live_[A-Za-z0-9]{8,}'),
  rx('<B>AGE-SECRET-KEY-[A-Z0-9]{20,}'),
  rx('<B>AIza[0-9A-Za-z_-]{35}'),
  rx('<B>eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]*'),
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
]
/**
 * An Authorization, Cookie or Set-Cookie header, in any form (a header line, or a JSON pair, escaped or not): the WHOLE value goes, whatever the
 * scheme (`Custom a,b` too): to the closing quote when the value is quoted, else to the end of the line.
 */
const HDR = String.raw`(?:authorization|(?:set-)?cookie)(?:\\?["'])?[ \t]*[:=][ \t]*`
// A quoted value runs to the matching UNESCAPED quote of the same kind (a backreference), so the other kind may sit inside it; with an escaped
// opening quote (`\"`) it runs to the next `\"`. An unquoted value runs to whitespace, quotes included.
const HEADER_QUOTED = rx(
  String.raw`(<B>${HDR})(?:(["'])((?:(?!\2)[^\\\r\n]|\\.)*)|\\(["'])((?:[^\\\r\n]|\\(?!\4))*))`,
  'gi',
)
const HEADER_PLAIN = rx(String.raw`(<B>${HDR})(?![ \t\\"']|<redacted>)[^\r\n]+`, 'gi')
/**
 * NAME=value, NAME: value, "NAME":"value", NAME = value and the same with escaped quotes (`{\"api_key\":\"x\"}` in prose), where the name says it
 * is a secret: the value goes (the name, the separator and the quotes stay). A quoted value runs to its matching quote; an unquoted one to the
 * next whitespace, so `PASS=ab,cd` and `PASS=ab"cd` go whole.
 */
const SECRET_ASSIGN = rx(
  String.raw`(<B>[A-Za-z0-9_.-]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL)[A-Za-z0-9_.-]*(?:\\?["'])?\s*[:=]\s*)(?:(["'])((?:(?!\2)[^\\]|\\.)*)|\\(["'])((?:[^\\]|\\(?!\4))*)|([^\s"'\\]\S*))`,
  'gi',
)
const opening = (q: string | undefined, escQ: string | undefined) => q ?? (escQ ? `\\${escQ}` : '')
/** https://user:pass@host: the user and password go. */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]+@/gi
/** A string under one of these keys is dropped whatever it looks like. */
const SECRET_KEY =
  /token|secret|password|passwd|api_?key|private_?key|authorization|credential|cookie|auth(?!or)|(?:^|[_-])key$|[a-z]Key$/i
/** The usage counters of the SDK's result and usage types: a NUMBER under a secret-looking key is zeroed unless it is one of these. (A string is always redacted.) */
const USAGE_COUNTERS = new Set(
  [
    'input_tokens',
    'output_tokens',
    'cache_creation_input_tokens',
    'cache_read_input_tokens',
    'ephemeral_5m_input_tokens',
    'ephemeral_1h_input_tokens',
    'inputTokens',
    'outputTokens',
    'cacheReadInputTokens',
    'cacheCreationInputTokens',
    'maxOutputTokens',
    'total_tokens',
    'context_tokens',
    'pre_tokens',
    'post_tokens',
  ].map((k) => k.toLowerCase()),
)
/** A number under one of these keys is a time (snake_case and camelCase). */
const TIME_KEY_I = /^(?:timestamp|ts)$|_at$|_timestamp$/i
const TIME_KEY_CAMEL = /[a-z](?:At|Time|Timestamp)$/

function placeholder(st: ScrubState, kind: string, original: string): string {
  const key = `${kind}\u0000${original.toLowerCase()}`
  let out = st.ids.get(key)
  if (out === undefined) {
    const n = [...st.ids.keys()].filter((k) => k.startsWith(`${kind}\u0000`)).length + 1
    out = kind === 'uuid' ? `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}` : `${kind}_placeholder${n}`
    st.ids.set(key, out)
  }
  return out
}

const quoted = (v: string) =>
  v.length > 1 && (v[0] === '"' || v[0] === "'") ? `${v[0]}${SCRUB_SECRET}${v[0]}` : SCRUB_SECRET

function scrubString(s: string, st: ScrubState): string {
  // a string that is itself a JSON object or list (a tool's input or result as text) is scrubbed as one, so its key names count
  const t = s.trim()
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      const parsed: unknown = JSON.parse(t)
      if (parsed && typeof parsed === 'object')
        return JSON.stringify(scrubValue(parsed, st, '', false), null, t.includes('\n') ? 2 : undefined)
    } catch {
      // not JSON after all: scrubbed as text below
    }
  }
  let out = s
    .replace(
      HEADER_QUOTED,
      (_m, head: string, q: string | undefined, _b: string, escQ: string | undefined) =>
        `${head}${opening(q, escQ)}${SCRUB_SECRET}`,
    )
    .replace(HEADER_PLAIN, `$1${SCRUB_SECRET}`)
  for (const re of SECRETS) out = out.replace(re, SCRUB_SECRET)
  out = out.replace(
    SECRET_ASSIGN,
    (_m, name: string, q: string | undefined, _b: string, escQ: string | undefined) =>
      `${name}${opening(q, escQ)}${SCRUB_SECRET}`,
  )
  out = out.replace(URL_USERINFO, `$1${SCRUB_SECRET}@`)
  for (const cwd of st.cwds) out = out.split(cwd).join(SCRUB_CWD).split(dashed(cwd)).join(dashed(SCRUB_CWD))
  if (st.home.length > 1) out = out.split(st.home).join(SCRUB_HOME).split(dashed(st.home)).join(dashed(SCRUB_HOME))
  out = out.replace(HOME_PATH, SCRUB_HOME)
  if (st.user.length > 2 && st.user !== SCRUB_USER) out = out.split(st.user).join(SCRUB_USER)
  out = out.replace(EMAIL, SCRUB_EMAIL)
  out = out.replace(UUID, (m) => (m.startsWith('00000000-0000-4000-8000-') ? m : placeholder(st, 'uuid', m)))
  out = out.replace(PREFIXED_ID, (m, kind: string) => (m.includes('_placeholder') ? m : placeholder(st, kind, m)))
  return out.replace(ISO_TIME, SCRUB_TIME)
}

function scrubValue(v: unknown, st: ScrubState, key: string, secret: boolean): unknown {
  // a secret-looking key makes every string below it a secret, however deep (objects and arrays alike)
  const under = secret || SECRET_KEY.test(key)
  if (typeof v === 'string') {
    if (key === 'signature') return 'signature-placeholder' // an opaque block bound to the account's session (a thinking block's)
    return under ? SCRUB_SECRET : scrubString(v, st)
  }
  if (typeof v === 'number') {
    if (TIME_KEY_I.test(key) || TIME_KEY_CAMEL.test(key)) return 0
    return under && !USAGE_COUNTERS.has(key.toLowerCase()) ? 0 : v
  }
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, st, key, under))
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) out[scrubString(k, st)] = scrubValue(x, st, k, under)
    return out
  }
  return v
}

/**
 * What each kind of `system` message keeps. The init message lists the machine's MCP servers, tools, plugins, commands, agents and skills,
 * which say who the account is, so it keeps almost nothing; a subtype not named here keeps only its type and subtype.
 */
const SYSTEM_KEEPS: Record<string, string[]> = {
  init: ['type', 'subtype', 'model', 'permissionMode', 'cwd', 'session_id'],
  status: ['type', 'subtype', 'status', 'permissionMode', 'session_id'],
  api_retry: ['type', 'subtype', 'attempt', 'max_retries', 'retry_delay_ms', 'error_status', 'session_id'],
  compact_boundary: ['type', 'subtype', 'session_id'],
}

/** A scrubbed copy of one SDK message (the input is not changed). */
export function scrubSdkMessage(message: unknown, st: ScrubState = newScrubState()): unknown {
  const m = message as Record<string, unknown> | null
  if (m && typeof m === 'object') {
    if (m.type === 'rate_limit_event') return { type: 'rate_limit_event', placeholder: true } // an account's limits say who it is
    if (m.type === 'system') {
      const keeps = SYSTEM_KEEPS[String(m.subtype)] ?? ['type', 'subtype']
      message = Object.fromEntries(keeps.filter((k) => k in m).map((k) => [k, m[k]]))
    }
  }
  return scrubValue(message, st, '', false)
}

/** The text-carrying field of a streamed delta, if it has one (text, a tool call's partial JSON, thinking). */
const DELTA_FIELDS = ['text', 'partial_json', 'thinking']

type Delta = { holder: Record<string, unknown>; field: string }

/** The streamed delta in a message, or null. */
function deltaOf(m: unknown): { index: number; d: Delta } | null {
  const ev = (m as { type?: unknown; event?: Record<string, unknown> } | null)?.event
  if ((m as { type?: unknown })?.type !== 'stream_event' || ev?.type !== 'content_block_delta') return null
  const delta = ev.delta as Record<string, unknown> | undefined
  const field = delta && DELTA_FIELDS.find((f) => typeof delta[f] === 'string')
  return delta && field ? { index: Number(ev.index), d: { holder: delta, field } } : null
}

// ---- the final check: a second, separate detector (written differently from the patterns above, on purpose) ----

const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|CREDENTIAL|COOKIE|AUTH(?!OR)/i
/** A secret-looking name, an optional closing quote, `:` or `=`, then the opening quote of the value if it has one (any form: pair, header, JSON). */
const NAME_VALUE =
  /([A-Za-z0-9_.-]*(?:KEY|TOKEN|SECRET|PASS|CREDENTIAL|COOKIE|AUTH(?!OR))[A-Za-z0-9_.-]*)(?:\\?["'])?\s*[:=]\s*(\\?["'])?/gi
/** An Authorization or Cookie line: whatever follows the marker (past its closing quote, if it was quoted) is a leak. */
const HEADER_LINE = /(?:authorization|(?:set-)?cookie)(?:\\?["'])?[ \t]*[:=][ \t]*(\\?["'])?([^\r\n]*)/gi
/** Token shapes anywhere in a string, even in the middle of a word. */
const SHAPES =
  /sk-[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE|eyJ[A-Za-z0-9_-]{10,}\.|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|xox[abprs]-[A-Za-z0-9]|glpat-[A-Za-z0-9_-]{10,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|[spr]k_live_|AGE-SECRET-KEY-|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|:\/\/[^\s/@:]*:[^\s/@]+@/
const ANY_HOME = /\/(?:home|Users)\/([^/\s"'`:\\]+)/g
/** A dash-encoded home folder (`-home-<name>`, as Claude names project folders): only the stand-in name may follow. */
const ANY_DASHED_HOME = /(?<![A-Za-z0-9])-(?:home|Users)-(?!alex(?![A-Za-z0-9]))/
const ANY_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
const ANY_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const ANY_ID = /\b(?:req|msg|toolu|srvtoolu)_[A-Za-z0-9]{6,}/g
/** A long run that could be a key or token: 40 or more of these characters. */
const LONG_RUN = /[A-Za-z0-9+/=_-]{40,}/g
const isMarker = (v: string) => v === '' || v === SCRUB_SECRET
const startsDelimited = (r: string, closer: string) =>
  r.startsWith(closer) && (r.length === closer.length || /^[\s,}\]]/.test(r[closer.length] ?? ''))

/** Is this long run something known and harmless: a placeholder, a sha (exactly 40 or 64 hex), or a stretch of dashes and equals signs? */
const PLACEHOLDER_TOKEN =
  /00000000-0000-4000-8000-[0-9a-f]{12}|(?:req|msg|toolu|srvtoolu)_placeholder\d+|signature-placeholder/g
function harmlessRun(run: string): boolean {
  // the exact placeholder tokens are taken out and each piece left is judged on its own: a key glued to a placeholder is not let through
  const pieces = run.split(PLACEHOLDER_TOKEN).filter((p) => p !== '')
  return pieces.every((p) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(p) || p.replace(/[^A-Za-z0-9]/g, '').length < 32)
}

/**
 * Does this string still hold anything the scrub is meant to take out? `joined` is the check on all text put together (it looks for pieces that
 * add up to a secret; the long-run rule is for single strings only, since put-together text makes runs of its own).
 */
export function looksLeaky(s: string, st: ScrubState, key: string, secret: boolean, joined = false): boolean {
  if ((secret || SECRET_NAME.test(key)) && key !== '' && !isMarker(s)) return true
  if (SHAPES.test(s)) return true
  for (const m of s.matchAll(HEADER_LINE)) {
    const v = m[2] ?? ''
    if (v === '') continue
    if (!v.startsWith(SCRUB_SECRET)) return true
    const rest = v.slice(SCRUB_SECRET.length)
    if (m[1] === undefined ? rest.trim() !== '' : !startsDelimited(rest, m[1])) return true
  }
  for (const m of s.matchAll(NAME_VALUE)) {
    if (USAGE_COUNTERS.has((m[1] ?? '').toLowerCase())) continue
    const r = s.slice((m.index ?? 0) + m[0].length)
    const opener = m[2] ?? ''
    if (opener === '') {
      // unquoted: the value runs to whitespace and must be the marker alone (or nothing)
      if (!isMarker(/^\S*/.exec(r)?.[0] ?? '')) return true
    } else {
      // quoted: the marker (or nothing), then the SAME quote that opened it, then a delimiter or the end
      if (!startsDelimited(r.startsWith(SCRUB_SECRET) ? r.slice(SCRUB_SECRET.length) : r, opener)) return true
    }
  }
  for (const m of s.matchAll(ANY_HOME)) if (m[1] !== SCRUB_USER) return true
  if (ANY_DASHED_HOME.test(s)) return true
  for (const m of s.matchAll(ANY_EMAIL)) if (m[0] !== SCRUB_EMAIL) return true
  for (const m of s.matchAll(ANY_UUID)) if (!m[0].startsWith('00000000-0000-4000-8000-')) return true
  for (const m of s.matchAll(ANY_ID)) if (!m[0].includes('_placeholder')) return true
  if (!joined) for (const m of s.matchAll(LONG_RUN)) if (!harmlessRun(m[0])) return true
  const literals = [
    ...st.cwds,
    st.home,
    dashed(st.home),
    ...st.cwds.map(dashed),
    st.user.length > 2 && st.user !== SCRUB_USER ? st.user : '',
  ]
  return literals.some((l) => l.length > 1 && s.includes(l))
}

/**
 * A whole recording, scrubbed. With partial messages on, text arrives as many small deltas, so a key or path can be split across two of
 * them and match no pattern in either. So the deltas of one content block are joined and scrubbed as one string (a tool call's
 * `partial_json` is parsed first and scrubbed as a value, so its key names count; one that does not parse is a leak), and the result put in the
 * block's FIRST delta (the rest are emptied): the recording still has the same messages in the same order. Then every message is
 * scrubbed on its own, and last a fail-closed check by a separate detector (`looksLeaky`): `leaks` names the places (never the text)
 * and the caller must not write the file when it is not empty.
 */
export function scrubSdkRecording(
  raw: readonly unknown[],
  st: ScrubState = newScrubState(),
  opts: { extraCheck?: RegExp } = {},
): { messages: unknown[]; leaks: string[] } {
  const leaks: string[] = []
  const msgs = structuredClone(raw) as unknown[]
  const open = new Map<string, Delta[]>()
  const join = (key: string) => {
    const group = open.get(key)
    open.delete(key)
    const first = group?.[0]
    if (!group || !first) return
    const joined = group.map((g) => String(g.holder[g.field])).join('')
    let text: string
    if (first.field === 'partial_json' && joined.trim() !== '') {
      try {
        text = JSON.stringify(scrubValue(JSON.parse(joined), st, '', false))
      } catch {
        leaks.push(`partial_json of content block ${key.split('\u0000')[0]} does not parse`)
        text = scrubString(joined, st)
      }
    } else text = scrubString(joined, st)
    first.holder[first.field] = text
    for (const g of group.slice(1)) g.holder[g.field] = ''
  }
  for (const m of msgs) {
    const hit = deltaOf(m)
    const ev = (m as { event?: { type?: string; index?: number } } | null)?.event
    if (hit) {
      const key = `${hit.index}\u0000${hit.d.field}`
      open.set(key, [...(open.get(key) ?? []), hit.d])
    } else if (ev?.type === 'content_block_stop' || ev?.type === 'content_block_start') {
      for (const k of [...open.keys()]) if (k.startsWith(`${Number(ev.index)}\u0000`)) join(k)
    } else if (ev?.type === 'message_start' || ev?.type === 'message_stop') {
      for (const k of [...open.keys()]) join(k)
    }
  }
  for (const k of [...open.keys()]) join(k)
  const messages = msgs.map((m) => scrubSdkMessage(m, st))
  const strings: string[] = []
  const walk = (v: unknown, path: string, key: string, secret: boolean) => {
    const under = secret || (key !== '' && SECRET_NAME.test(key))
    if (typeof v === 'string') {
      strings.push(v)
      if (looksLeaky(v, st, under ? key : '', under) || opts.extraCheck?.test(v)) leaks.push(path)
    } else if (Array.isArray(v)) {
      for (const [i, x] of v.entries()) walk(x, `${path}[${i}]`, key, under)
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (looksLeaky(k, st, '', false)) leaks.push(`${path} (a key name)`)
        walk(x, `${path}.${k}`, k, under)
      }
    }
  }
  for (const [i, m] of messages.entries()) walk(m, `#${i}`, '', false)
  const all = strings.join('')
  if (looksLeaky(all, st, '', false, true) || opts.extraCheck?.test(all)) leaks.push('all text joined')
  return { messages, leaks }
}
