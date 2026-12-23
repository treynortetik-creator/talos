// Ported from t3code scripts/generate-release-notes.ts, commit e783df705d01577366c19e6bb2743c1386b07261, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// (formatReleaseSummary: at most seven "**Label.** One sentence." bullets, new abilities first, and a count of the rest.)
//
// What a Mac release says is new, in a few plain bullets taken from CHANGELOG.md. T3 asks a model to pick from the commits; here the
// changelog already says each change in plain words, so nothing is sent anywhere and every bullet is a sentence a person wrote.
// release-publish.sh runs it over the changelog of the last release and of this one. Empty when nothing is new.

const MAX_HIGHLIGHTS = 7
const MAX_DETAIL = 220
const VERSION_HEADING = /^The Mac app says version /
/** Words and marks a person who has never seen code would not know. Such a change is counted, not shown. */
const JARGON =
  /[`<>@[\]\\*_{}$|~]|https?:|\w\/\w+\/|\.(?:md|json|sh)\b|\b(?:relay|bridge|kit|repo|repository|git|hook|hooks|webhook|MCP|API|OAuth|CLI|SDK|JSON|UTC|WSL|database|token|regex|filter|commit|symlink|hard links?|sandbox|allowlist|compaction|terminal|Chronos|Nyx|Tailscale|Linux|Windows|signature|signing|CI|Docker|pull requests?)\b/i
/** How a heading, or a bullet with no heading, starts when the change is to our own CI: no user meets it, so it is not counted either. */
const OUR_CI = /^(?:(?:The|Local) )?(?:CI|ci-local)\b/
/** What a version's first bullet may say before its change: "This release is 0.1.30. 0.1.29 was a release candidate that ...". */
const VERSION_LINE = /^(?:(?:This release is \d+\.\d+\.\d+|\d+\.\d+\.\d+ was [^.]*)\.(?:\s+|$))+/

interface Change {
  /** What makes it the same change in both changelogs: its heading, or its own words under a version heading. */
  readonly key: string
  readonly label: string
  readonly text: string
}

/** The top bullets of a section, each with the indented lines it goes on over; a bullet under a bullet is left out. */
function readBullets(lines: readonly string[]): string[] {
  const bullets: string[] = []
  let open = false
  for (const line of lines) {
    if (line.startsWith('- ')) {
      bullets.push(line.slice(2).trim())
      open = true
    } else if (/^\s+[-*] /.test(line)) open = false
    else if (open && /^\s+\S/.test(line)) bullets.push(`${bullets.pop()} ${line.trim()}`)
  }
  return bullets
}

/** The changes of a changelog, newest first: one per section, or one per bullet of a version that lists them itself. */
function readChanges(changelog: string): Change[] {
  return changelog
    .replace(/\r/g, '')
    .split(/^## /m)
    .slice(1)
    .flatMap((section): Change[] => {
      const [heading = '', ...lines] = section.split('\n')
      const bullets = readBullets(lines)
      if (!VERSION_HEADING.test(heading))
        return [{ key: heading.trim(), label: heading.trim(), text: bullets[0] ?? '' }]
      return bullets
        .filter((b) => !b.startsWith('The entries below'))
        .map((b) => ({ key: `${heading.trim()}\n${b}`, label: '', text: b.replace(VERSION_LINE, '') }))
        .filter((c) => c.text)
    })
    .filter(({ label, text }) => !OUR_CI.test(label || text))
}

/** The changes of `now` that `before` does not have. A heading used again counts as new, so match from the oldest up. */
function newChanges(before: string, now: string): Change[] {
  const had = new Map<string, number>()
  for (const { key } of readChanges(before)) had.set(key, (had.get(key) ?? 0) + 1)
  return readChanges(now)
    .reverse()
    .filter(({ key }) => {
      const left = had.get(key) ?? 0
      if (left > 0) had.set(key, left - 1)
      return left === 0
    })
    .reverse()
}

/** Whether every quote and bracket opened in `s` is closed in it. */
const isWhole = (s: string) => {
  const count = (mark: string) => s.split(mark).length - 1
  return count('"') % 2 === 0 && count('“') === count('”') && count('(') === count(')')
}

/** The sentences of `text`; a stop inside quotes or brackets does not end one. */
function sentencesOf(text: string): string[] {
  const sentences: string[] = []
  let open = ''
  for (const piece of text.split(/(?<=[.!?]["”)]?)\s+(?=["“]?[A-Z])/)) {
    open = open ? `${open} ${piece}` : piece
    if (!isWhole(open)) continue
    sentences.push(open)
    open = ''
  }
  return open ? [...sentences, open] : sentences
}

/** Where "now" and "no longer" do not say how it is now: set phrases, a button's name, and what the app used to do. */
const NOT_NOW = [
  /["“][^"“”]*["”]/g,
  /\b(?:until|till|right|by|just|not|run|update) now\b|\bnow and (?:then|again)\b/gi,
  /\b(?:that|which|who|was|were|had|did|could|would) no longer\b/gi,
  /(?<!\b(?:is|are|be|been|being|get|gets|and|or) )\b(?:now|no longer) (?:said|had|was|were|did|went|came|\w*[^\We]ed)\b/gi,
]

/** Only "now" and "no longer" tell the new way from the old one: "can" and "never" are as common in what used to go wrong. */
const saysHowItIsNow = (sentence: string) =>
  !/^(?:Before|Until|Till|Previously|Earlier)\b/.test(sentence) &&
  /\b(?:now|no longer)\b/i.test(NOT_NOW.reduce((rest, old) => rest.replace(old, ' '), sentence))

/** Two cases that only the sentences before could name, so not even a heading does. */
const LEANS_ON_TEXT = /\bin (?:that|this|both|either|these|those|such) (?:an? )?cases?\b/i
/** With no heading above it, a sentence that points back ("They now ...", "such a folder") points at nothing. */
const LEANS_ON_HEADING =
  /^(?:(?:For now|Now|So|But|And),? )?(?:it|its|they|their|this|that|these|those|both)\b|\bsuch an?\b/i

/**
 * The sentences of a change that a reader can follow on the page, which shows one alone. Under a heading, any may be it. With no heading,
 * only the first: a later one may point back in ways no list of words can tell ("The window now closes", "while it waits").
 */
function standAlone(label: string, text: string): string[] {
  const sentences = sentencesOf(text)
  if (label) return sentences.filter((s) => !LEANS_ON_TEXT.test(s))
  return sentences.slice(0, 1).filter((s) => !LEANS_ON_TEXT.test(s) && !LEANS_ON_HEADING.test(s))
}

/** The sentence that says how it is now, without issue numbers; none when it is too long, cut off or not in plain words. */
function plainDetail({ label, text }: Change): string | undefined {
  const detail = standAlone(label, text.replace(/\s*\([^()]*#\d+[^()]*\)/g, '')).find(saysHowItIsNow)
  if (!detail || detail.length > MAX_DETAIL || !isWhole(detail) || JARGON.test(`${label} ${detail}`)) return undefined
  return detail
}

/** A fix tells, in its heading or its text, what used to go wrong. */
const isFix = ({ label, text }: Change) =>
  /\b(?:before,|(?:before this|until now|used to|no longer|never)\b)/i.test(`${label} ${text}`)

export function releaseHighlights(before: string, now: string): string {
  const changes = newChanges(before, now)
  const plain = changes.flatMap((change) => {
    const detail = plainDetail(change)
    return detail ? [{ change, detail }] : []
  })
  const highlights = [...plain.filter((p) => !isFix(p.change)), ...plain.filter((p) => isFix(p.change))].slice(
    0,
    MAX_HIGHLIGHTS,
  )
  const bullets = highlights.map(({ change: { label }, detail }) =>
    label ? `- **${label.replace(/\.$/, '')}.** ${detail}` : `- ${detail}`,
  )
  const count = changes.length - highlights.length
  if (count === 0) return bullets.join('\n')
  const rest = `${count} ${bullets.length ? 'more ' : ''}${count === 1 ? 'fix or improvement' : 'fixes and improvements'}.`
  return bullets.length ? `${bullets.join('\n')}\n\nPlus ${rest}` : rest
}
