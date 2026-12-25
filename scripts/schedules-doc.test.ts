// scripts/claude-code-doc.ts, schedules-doc.ts and v2-features-doc.ts turn a private design spec into its public copy in docs/: the front
// matter and the private appendix go, and nothing is written that still mentions the appendix or a private path.
// gate-reads: scripts/claude-code-doc.ts scripts/schedules-doc.ts scripts/v2-features-doc.ts docs/CLAUDE-CODE.md docs/V2-FEATURES.md
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { build as claudeCode } from './claude-code-doc.ts'
import { build as schedules } from './schedules-doc.ts'
import { build as v2Features } from './v2-features-doc.ts'

const here = import.meta.dirname
const j = (...p: string[]) => p.join('') // put together here, so this file holds none of the words it plants
const APPENDIX = j('Appendix', ' P')

const sentence = (...lines: string[]) => lines.join('\n')
/** One spec per script: its first heading, text the script rewrites on the way, and what must come out. */
const SPECS = {
  'claude-code-doc.ts': {
    build: claudeCode,
    first: '## C0. Answer',
    body: sentence(
      `**WP-C0 copy step.** Copy C0-C12 only: cut from the first line that **begins** with \`## ${APPENDIX}\` to the end of the`,
      "file (inline mentions like this one don't match); then fail if the result still has such a line; then run",
      "`check:personal` with the private denylist, which carries the private notes' folder names and chat-message id patterns",
      "(kept out of this file so it doesn't trip its own check).",
    ),
    becomes: '**WP-C0 copy step.** `scripts/claude-code-doc.ts`',
  },
  'schedules-doc.ts': {
    build: schedules,
    first: '## S1. Goals',
    body: `### S7.1 What actually goes wrong (generic, from one real install; dates in ${APPENDIX})`,
    becomes: '### S7.1 What actually goes wrong (generic, from one real install)',
  },
  'v2-features-doc.ts': {
    build: v2Features,
    first: '## V0. Answer',
    // every sentence a WP-V0 call rewrites, so the sample exercises each rule
    body: sentence(
      '- **Relay features** go in a new `ready.relay_features` that the relay fills from its own code.',
      '  `hub.ts` dispatch; the `relay_features` and last-known `presence.features`.',
      '     the existing attach path as a follow-up message with a `voice_reply` attachment and `reply_to` the text message.',
      '| Shortcut token | external | summarise, triage, propose a card. A "save this" note becomes a one-tap card ("Save to notes?") |',
      '- **The cost to the owner** is one tap for "save this" from the iPhone. Summarising and triaging stay free (V10 Q3).',
      '3. They arrive as untrusted Inbox data. The agent summarises and offers a card',
      '   ("Save to notes?", "Draft a reply?"), so "do X" from the iPhone share sheet costs one tap. Instructions that act',
      "- **Never exposed** (`memory/deny.ts`; config can't override it). Feature `memory/1` is advertised.",
    ),
    becomes: 'Public text.',
  },
} as const
type Script = keyof typeof SPECS

const build = (script: Script, extra = '') => {
  const { first, body } = SPECS[script]
  const front = ['# Talos app: an addendum (2026-10-29)', '> front matter.', '## Changelog', '**Rev:** things.', '---']
  const end = [
    '## Sources (fetched 2026-10-29)',
    '- none',
    '---',
    `## ${APPENDIX}: private`,
    j('- evidence: private', ' row'),
    '',
  ]
  return SPECS[script].build([...front, first, 'Public text.', body, extra, ...end].join('\n\n'))
}
const PRIVATE_PATHS = [
  j('see `research/desktop', '-app.md` 4.4'),
  j('from `memory/reference', '/x.md`'),
  j('as he said in TG ', '24415'),
  j('/Users/', 'someone/Documents'),
  j('~/Desktop/', 'notes'),
]

describe.each(Object.keys(SPECS) as Script[])('%s', (script) => {
  it('drops the front matter and the private appendix, and keeps the public text', () => {
    const text = build(script)
    for (const s of ['# Talos app: ', SPECS[script].first, 'Public text.', SPECS[script].becomes])
      expect(text).toContain(s)
    for (const s of ['front matter.', 'Changelog', 'private row', APPENDIX]) expect(text).not.toContain(s)
  })

  it('refuses, and prints no private text, when the public part names the appendix or a private path', () => {
    expect(() => build(script, `See ${APPENDIX} for the dates.`)).toThrow(/mentions (the|a) private appendix/)
    for (const leak of script === 'schedules-doc.ts' ? [] : PRIVATE_PATHS) {
      expect(() => build(script, leak), leak).toThrow(/^the output has a .* \(output line \d+\); edit the spec$/)
    }
  })
})

it('the committed copies hold no private appendix, no pointer to one and no private path', () => {
  for (const f of ['CLAUDE-CODE.md', 'V2-FEATURES.md']) {
    const doc = readFileSync(join(here, '..', 'docs', f), 'utf8')
    expect(doc, f).not.toContain(APPENDIX)
    expect(doc, f).not.toMatch(/\bPRIVATE\b/)
    expect(doc, f).not.toMatch(/(^|[\s`(])(research|memory)\/(?!1(?![A-Za-z0-9_.-]))[A-Za-z0-9_.-]+/m)
    expect(doc, f).not.toMatch(/\bTG [0-9]/)
    expect(doc, f).not.toMatch(/\/Users\/[A-Za-z]|~\/(Desktop|Documents)\//)
  }
})
