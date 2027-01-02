// Read-aloud on request (the play button on an agent message). The app sends a signed `speak.request` for one message id;
// the Mac turns THAT stored message into speech with the owner's own TTS command and answers `speak.result` with the audio
// as a media ref. The text is never sent by the app: the Mac reads its own copy, so a request cannot make it speak
// anything the agent did not write. Pure helpers here; the bridge and the app both import them.
import { closesFence, fenceLine, markdownToPlain, plainLines } from './markdown-plain.ts'
import { stripExternalBlocks } from './untrusted.ts'

export const SPEAK_FEATURE = 'speak/1'
/** This Mac answers an ask without a tap (`fresh: false`) only with a voice that costs nothing. An older one may use a paid voice for it.
 *  It also reads `again` on an ask. */
export const SPEAK_AHEAD_FEATURE = 'speak-ahead/1'

/** The most characters read aloud for one message. About five minutes of speech; the rest is left unread and the app says so. */
export const SPEAK_MAX_CHARS = 4000
/** Anything shorter than this after cleaning is not worth a synthesis (a lone emoji, a bare "ok"). */
export const SPEAK_MIN_CHARS = 2
/** How often the app asks again while the Mac is still making the audio. */
export const SPEAK_POLL_MS = 1500
/**
 * How often the app asks again while the Mac is sending a long message in pieces ('partial'), so the next piece is there
 * before the one playing ends. 750 ms keeps one tap under the relay's read-aloud budget (90 a minute, refilled 1.5 a second).
 */
export const SPEAK_PARTIAL_POLL_MS = 750
/**
 * Until the first audio is there, for at most SPEAK_FIRST_POLL_WINDOW_MS after the tap, the app asks this often: the first piece
 * of a long message takes a few seconds, and how soon it is heard is the point of reading in pieces.
 */
export const SPEAK_FIRST_POLL_MS = 500
export const SPEAK_FIRST_POLL_WINDOW_MS = 15_000
/** The most pieces one message is read in (`parts` on `speak.result`). The Mac merges the rest into the last piece. */
export const SPEAK_MAX_PARTS = 24
/** The most `marks` one piece carries. Past it the last one stays marked until the next piece. */
export const SPEAK_MAX_MARKS = 200
/**
 * In one piece of audio: from about `at` (0 to 1, a share of the piece's length) line `line` of the message is read (0 = the first
 * line of its Markdown). The voice gives no times, so `at` is reckoned from the length of the words before it; only the start of a
 * piece is exact.
 */
export type SpeakMark = { line: number; at: number }
/** Never read more than this much of the message into memory before cleaning it. */
const SPEAK_INPUT_CAP = 200_000

/** Why a request failed. The list is open: an app that meets a value it does not know shows the Mac's own `message`. */
export const SPEAK_REASONS = [
  'no_tts', // TALOS_APP_TTS_CMD is not set on the Mac
  'not_found', // no such agent message in that thread
  'nothing_to_read', // only code or markup: nothing to say
  'tts_failed', // the command failed, timed out or wrote no audio
  'upload_failed', // the audio was made but the relay would not take it
  'busy', // too many syntheses at once
] as const
export type SpeakReason = (typeof SPEAK_REASONS)[number]

export type Speakable = {
  text: string
  /** Characters in the cleaned message before the cap. */
  total: number
  truncated: boolean
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips control characters (NUL would make the command fail to start)
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

// Real HTML only. A comparison ("count<limit and size>0") or a generic type ("Map<string, number>") is prose and stays.
// Every form below ends in a body of at most 200 characters with no `<` or `>` in it, and nothing nests a repeat, so a
// hostile run of hyphens, braces or openers costs at most 200 steps per `<` (no catastrophic backtracking).
//  1. a known element name (more than one letter), then anything: bare attributes (`<details open>`), a spaced `=`,
//     JSX props (`<div {...props}>`) all go. Cost: a prose word that is also an element name ("size<time and x>0") goes too.
//  2. a one-letter name (a b i p q s u) is also a variable in prose ("a<b and c>d"), so it counts only as `<b>`, `</b>`
//     or with attributes that prose does not use: `name=value`, `hidden`, `inert`, `autofocus`, `itemscope`, `download`.
//     Any other bare attribute on one (`<a name>`) is kept as prose: a known trade-off.
//  3. a custom element: a name with a hyphen (`<my-widget>`). A placeholder like `<branch-name>` goes, as it always did.
//  4. any other name followed by `name=value` attributes (`<Foo bar="1">`), or a self-closing `<Foo />`.
//  5. any closing tag with no attributes (`</Foo>`): prose does not close what it never opened.
// Tags that need a look at the text around them (`<Foo>`, `<Foo open />`, `<Foo {...p}>`) are in dropComponentTags.
const HTML_NAMES =
  'abbr|address|area|article|aside|audio|base|bdi|bdo|big|blockquote|body|br|button|canvas|caption|center|cite|code|col|colgroup|data|dd|del|details|dfn|dialog|dir|div|dl|dt|em|embed|fieldset|figcaption|figure|font|footer|form|h[1-6]|head|header|hr|html|iframe|img|input|ins|kbd|label|legend|li|link|main|map|marquee|mark|math|menu|meta|meter|nav|nobr|noscript|object|ol|optgroup|option|output|param|picture|pre|progress|rp|rt|ruby|samp|script|search|section|select|slot|small|source|span|strike|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|time|title|tr|track|tt|ul|var|video|wbr'
const BODY = String.raw`[^<>\n]{0,200}>`
const KV = String.raw`[A-Za-z_:@][\w:.-]*[ \t]*=[ \t]*(?:"[^"\n]*"|'[^'\n]*'|[^\s"'>]+)`
const BARE = String.raw`(?:hidden|inert|autofocus|itemscope|download)(?=[\s/>])`
const HTML_TAG = new RegExp(
  [
    String.raw`(?:${HTML_NAMES})(?=[\s/>])${BODY}`,
    String.raw`[abipqsu](?=[\s/>])(?=${BODY})(?:[ \t]+(?:${KV}|${BARE}))*[ \t]*/?>`,
    String.raw`[A-Za-z]\w*-[\w-]*(?=[\s/>])${BODY}`,
    String.raw`[A-Za-z][\w:.-]*(?=[ \t]+[A-Za-z_:@][\w:.-]*[ \t]*=)${BODY}`,
    String.raw`[A-Za-z]\w*[ \t]*/>`,
  ]
    .map((alt) => `</?(?:${alt})`)
    .concat(String.raw`</[A-Za-z][\w:.-]*[ \t]*>`)
    .join('|'),
  'gi',
)

const ANY_TAG = /<(\/?)([A-Za-z][\w:.-]*)(?=[\s/>])([^<>\n]{0,200})>/g
/** A component's name: `Foo`, `Tabs.Item`. */
const COMPONENT = /^[A-Z][\w:-]*(?:\.[A-Z][\w:-]*)*$/
/** What stands before a comparison or a type argument: `count<limit`, `f(x)<limit`, `Promise<Foo>`. */
const OPERAND_END = /[\p{L}\p{N}_)\]]/u
// The parts of an attribute list. No text matches two of them in two ways, so a list that is not one fails in linear time.
const IN_BRACES = String.raw`(?:[^{}]|\{[^{}]*\})*\}`
const SPREAD = String.raw`\{[ \t]*\.\.\.${IN_BRACES}`
const ATTR_NAME = String.raw`[A-Za-z_:@][\w:.-]*`
const VALUED = String.raw`${ATTR_NAME}[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|\{${IN_BRACES}|[^\s"'{=][^\s"']*)`
const ATTRS = new RegExp(String.raw`^(?:[ \t]+(?:${VALUED}|${SPREAD}|${ATTR_NAME}))*[ \t]*/?$`)
const HAS_SPREAD = new RegExp(SPREAD)
const NOT_BARE = new RegExp(`${VALUED}|${SPREAD}`, 'g')
/** The most bare words read as attributes of a self-closing or spread tag. More of them are a sentence. */
const MAX_BARE = 3

/**
 * Drops the tags whose name alone does not tell them from prose:
 *  - a self-closing component (`<Foo open />`) and any tag with a JSX spread (`<Foo {...p}>`), if all of it is attributes;
 *  - the opener (`<Foo>`, `<Foo open>`) nearest before each closing tag of the same name. With no closer it is a placeholder.
 * Prose wins when it could be either, so these are read aloud, a known trade-off: an opener or a tag with bare attributes
 * straight after a word (`5<Badge>new</Badge>` looks like `Promise<Foo>`), and a tag that is a whole code span, which the
 * sentence is about. A comparison with a space before its `<`, few words and a `/>` or a matching closer still goes.
 */
function dropComponentTags(s: string): string {
  const drop = new Set<number>()
  const open = new Map<string, number[]>()
  for (const m of s.matchAll(ANY_TAG)) {
    const [tag, slash, name, attrs] = m as unknown as [string, string, string, string]
    if (slash) {
      const opener = attrs.trim() === '' ? open.get(name)?.pop() : undefined
      if (opener !== undefined) drop.add(opener)
      continue
    }
    const before = s[m.index - 1] ?? ''
    if (before === '`' && s[m.index + tag.length] === '`') continue
    const glued = OPERAND_END.test(before)
    const selfClosing = attrs.endsWith('/')
    if (ATTRS.test(attrs) && (HAS_SPREAD.test(attrs) || (selfClosing && COMPONENT.test(name)))) {
      const bare = attrs.replace(NOT_BARE, ' ').match(/[^\s/]+/g)?.length ?? 0
      if (bare <= (glued ? 0 : MAX_BARE)) drop.add(m.index)
    }
    // a single small letter is a variable in prose (form 2 above)
    if (glued || selfClosing || /^[a-z]$/.test(name)) continue
    const openers = open.get(name)
    if (openers) openers.push(m.index)
    else open.set(name, [m.index])
  }
  if (drop.size === 0) return s
  return s.replace(ANY_TAG, (tag, _slash, _name, _attrs, at: number) => (drop.has(at) ? ' ' : tag))
}

const INDENT = String.raw`^([^\S\n\r\u2028\u2029]*)`
const TASK_BOX = new RegExp(String.raw`${INDENT}- \[[ xX]\]\s+`, 'gm')
const BULLET = new RegExp(`${INDENT}- `, 'gm')

/** Drops fenced code blocks entirely (an unclosed fence takes the rest of the message). `kept`: the line each one left came from. */
function dropFences(md: string): { text: string; kept: number[] } {
  const out: string[] = []
  const kept: number[] = []
  let fence: { ch: string; len: number } | null = null
  for (const [i, line] of md.replace(/\r\n?/g, '\n').split('\n').entries()) {
    if (fence === null) {
      fence = fenceLine(line)
      if (!fence) {
        out.push(line)
        kept.push(i)
      }
    } else if (closesFence(fence, line)) fence = null
  }
  return { text: out.join('\n'), kept }
}

/** Tags, images and addresses go. Every line stays a line. */
const dropMarkup = (s: string): string =>
  dropComponentTags(s)
    .replace(HTML_TAG, ' ') // html tags
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, ' ') // images say nothing aloud
    .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1') // a link reads as its words, not its address
    .replace(/\bhttps?:\/\/[^\s)>\]]+/gi, 'a link')

const DISPLAY_MATH = /\$\$[^$]*\$\$/g // not speakable

// The indent of a list mark is matched within its own line (INDENT). With `\s*` it ran on over every blank line below, once
// per line, and a message of many tag lines (blank by now) held the Mac's bridge for seconds.
const tidy = (plain: string): string =>
  plain
    .replace(/`+/g, '')
    .replace(TASK_BOX, '$1- ') // task list boxes
    .replace(BULLET, '$1') // bullets are line breaks when spoken
    .replace(/ \u00b7 /g, ', ') // table cells
    .replace(CONTROL, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')

/** The whole message as it is read, before the cap. */
const spoken = (prose: string): string => tidy(markdownToPlain(prose.replace(DISPLAY_MATH, ' '))).trim()

const capInput = (md: string): string => (md.length > SPEAK_INPUT_CAP ? md.slice(0, SPEAK_INPUT_CAP) : md)

/**
 * For each line of `speakableText(md).text`, the line of `md` it came from; a text the cap cut has the first of them. Null when
 * that cannot be told for certain (a formula over several lines inside a sentence, a block of untrusted content): then nothing
 * is marked, never the wrong paragraph.
 */
export function spokenLines(md: string): number[] | null {
  const input = capInput(md)
  if (stripExternalBlocks(input) !== input) return null
  const { text, kept } = dropFences(input)
  const prose = dropMarkup(text)
  const sameLines = prose.replace(DISPLAY_MATH, (m) => ` ${m.replace(/[^\n]/g, '')}`)
  const read = plainLines(sameLines)
    .map((l) => ({ text: tidy(l.text).replace(/^ +| +$/g, ''), line: kept[l.line] as number }))
    .filter((l) => l.text !== '')
  const whole = read.map((l) => l.text).join('\n')
  return whole.trim() === spoken(prose) ? read.map((l) => l.line) : null
}

/**
 * What the speaker reads for a stored message: no code blocks, no markdown marks, no link addresses, no untrusted-content
 * wrappers, no control characters, at most `SPEAK_MAX_CHARS` (cut at a sentence end when there is one near the cap).
 */
export function speakableText(md: string): Speakable {
  const s = spoken(dropMarkup(dropFences(stripExternalBlocks(capInput(md))).text))
  const chars = Array.from(s)
  if (chars.length <= SPEAK_MAX_CHARS) return { text: s, total: chars.length, truncated: false }
  const head = chars.slice(0, SPEAK_MAX_CHARS).join('')
  // prefer ending on a sentence or line end in the last fifth, else on a word
  const floor = Math.floor(head.length * 0.8)
  let cut = -1
  for (let i = head.length - 1; i >= floor; i--) {
    const c = head[i] as string
    if (c === '\n' || ((c === '.' || c === '!' || c === '?') && (head[i + 1] === ' ' || i === head.length - 1))) {
      cut = i + 1
      break
    }
  }
  if (cut < 0) cut = Math.max(head.lastIndexOf(' '), floor)
  return { text: head.slice(0, cut).trim(), total: chars.length, truncated: true }
}
