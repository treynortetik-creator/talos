// Ported from t3code packages/client-runtime/src/secretRequest.ts, commit 62611089, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
//
// Finds a well-known API key in pasted text (#2500): the key formats, the "is it random" check and the public-name list are T3's. Changed
// here: a key is also found inside a line of words, one key is taken at a time, and each format has the plain name the owner reads.
// It knows these formats only. An ordinary password is not found, and nothing on the screen says it would be.

import { loneKeys, mixedRun, spokenPasswords, withoutKeyBlocks } from './quiet-lines.ts'
import { redact } from './redact.ts'

type KeyShape = {
  /** The name the owner is offered ("OpenAI key"). */
  readonly label: string
  /** Group 1 is the documented prefix; group 2, if any, is the random part. */
  readonly pattern: RegExp
  /** The random part's alphabet, checked so camelCase names and readable slugs don't match. */
  readonly body: 'alnum' | 'letters' | null
}

// Whole-token matches on documented prefixes and lengths only: a false positive interrupts an
// ordinary paste, so an unlisted key shape is left alone.
const KEY_SHAPES: readonly KeyShape[] = [
  { label: 'OpenRouter key', pattern: /^(sk-or-v1-)[0-9a-f]{64}$/, body: null },
  { label: 'Anthropic key', pattern: /^(sk-ant-(?:api03|admin01)-)([A-Za-z0-9_-]{93})AA$/, body: 'alnum' },
  { label: 'Claude key', pattern: /^(sk-ant-oat01-)[A-Za-z0-9_-]{80,120}$/, body: 'alnum' },
  {
    label: 'OpenAI key',
    pattern:
      /^(sk-(?:proj|svcacct|admin)-)(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})T3BlbkFJ(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})$/,
    body: 'alnum',
  },
  { label: 'OpenAI key', pattern: /^(sk-)[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}$/, body: 'alnum' },
  { label: 'GitHub key', pattern: /^(gh[pousr]_)[A-Za-z0-9]{36}$/, body: 'alnum' },
  { label: 'GitHub key', pattern: /^(github_pat_)[A-Za-z0-9]{22}_[A-Za-z0-9]{59}$/, body: 'alnum' },
  { label: 'Google key', pattern: /^(AIza)[0-9A-Za-z_-]{35}$/, body: 'alnum' },
  { label: 'Groq key', pattern: /^(gsk_)[A-Za-z0-9]{52}$/, body: 'alnum' },
  { label: 'xAI key', pattern: /^(xai-)[A-Za-z0-9]{80}$/, body: 'alnum' },
  { label: 'Hugging Face key', pattern: /^(hf_)[A-Za-z]{34}$/, body: 'letters' },
  { label: 'Perplexity key', pattern: /^(pplx-)[A-Za-z0-9]{48}$/, body: 'alnum' },
  { label: 'Replicate key', pattern: /^(r8_)[A-Za-z0-9]{37}$/, body: 'alnum' },
  { label: 'Stripe key', pattern: /^((?:sk|rk)_(?:live|test)_)[A-Za-z0-9]{24,247}$/, body: 'alnum' },
  { label: 'npm key', pattern: /^(npm_)[A-Za-z0-9]{36}$/, body: 'alnum' },
  { label: 'Linear key', pattern: /^(lin_api_)[A-Za-z0-9]{40}$/, body: 'alnum' },
  { label: 'SendGrid key', pattern: /^(SG\.)[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/, body: 'alnum' },
  { label: 'Slack key', pattern: /^(xox[bp]-)\d{6,}-\d{6,}(?:-\d{6,})?-[A-Za-z0-9]{24,64}$/, body: null },
]

// Build tools ship variables with these prefixes to the browser, so a NAME=value line using one
// holds a value its owner already publishes.
const PUBLIC_NAME =
  /(?:^|[^A-Za-z0-9_])(?:NEXT_PUBLIC_|NUXT_PUBLIC_|EXPO_PUBLIC_|PUBLIC_|VITE_|REACT_APP_|VUE_APP_|GATSBY_|STORYBOOK_)[A-Za-z0-9_]{0,64}[ \t]{0,8}=[ \t]{0,8}["']?$/i

// Random bodies have both cases with two capitals in a row somewhere (and a digit, when the
// alphabet has digits); camelCase names and Title-Case slugs almost never do.
function looksRandom(body: string, alphabet: 'alnum' | 'letters'): boolean {
  return /[a-z]/.test(body) && /[A-Z]{2}/.test(body) && (alphabet === 'letters' || /\d/.test(body))
}

function keyLabel(value: string): string | null {
  for (const shape of KEY_SHAPES) {
    const match = shape.pattern.exec(value)
    if (match === null) continue
    const prefix = match[1] ?? ''
    const body = match[2] ?? value.slice(prefix.length)
    return shape.body !== null && !looksRandom(body, shape.body) ? null : shape.label
  }
  return null
}

export type PastedKey = {
  /** The key alone. */
  value: string
  /** The plain name its format tells. */
  label: string
  /** The pasted text with the key taken out, wherever it stood in it. */
  rest: string
}

/** `text` with every copy of the key gone, and with it the `NAME=` of a line that held nothing else. */
function without(text: string, value: string): string {
  const rest = text
    .split('\n')
    .map((line) => {
      if (!line.includes(value)) return line
      const left = line.split(value).join('')
      return /^\s*(?:export\s+)?(?:[A-Za-z_][A-Za-z0-9_]{0,63}\s*=)?[\s"'`]*$/.test(left) ? null : left
    })
    .filter((line) => line !== null)
    .join('\n')
  return rest.trim() ? rest : ''
}

/** The first well-known key in `text`, or null. A key inside a web address is left alone: it is part of the link. */
export function findPastedKey(text: string): PastedKey | null {
  for (const m of text.matchAll(/[A-Za-z0-9_.-]{20,}/g)) {
    // a sentence's full stop is not part of the key
    const value = m[0].replace(/^\.{1,3}|\.{1,3}$/g, '')
    if (value.length > 512) continue
    const label = keyLabel(value)
    if (label === null) continue
    const before = text.slice(Math.max(0, m.index - 2048), m.index)
    if (/:\/\/[^\s"'`<>]*$/.test(before) || PUBLIC_NAME.test(before.slice(-120))) continue
    return { value, label, rest: without(text, value) }
  }
  return null
}

/** How a key of a well-known format begins, wherever that stands in a run of characters. */
const KEY_START =
  /(?:^|[^A-Za-z0-9])(?:sk-|gh[pousr]_|github_pat_|AIza|gsk_|xai-|hf_|pplx-|r8_|[sr]k_(?:live|test)_|npm_|lin_api_|SG\.|xox[bp]-)/
/** No name needs more of a message than this. */
const NAMED_FROM = 8000

/** A long run of characters that may be a key, or a piece of one: it begins like one, or a part of it reads as random. */
const maybeKey = (run: string): boolean =>
  KEY_START.test(run) ||
  looksRandom(run, 'alnum') ||
  run.split(/[_.-]/).some((p) => p.length >= 16 && (looksRandom(p, 'letters') || (/\d/.test(p) && /[A-Za-z]/.test(p))))

/** `text` without a key that white space broke apart: a run that begins like one, and the mixed runs right after it. */
function withoutBrokenKeys(text: string): string {
  const piece = (run = ''): boolean => mixedRun(run) || looksRandom(run, 'letters')
  let inKey = false
  return text
    .split(/(\s+)/)
    .map((run, i, all) => {
      if (i % 2) return run
      if (inKey && piece(run)) return ''
      inKey = KEY_START.test(run)
      return inKey && piece(all[i + 2]) ? '' : run
    })
    .join('')
}

/** A word that names a secret. */
const SECRET_WORD =
  /(?<![\p{L}\p{N}])(?:pass(?:word|code|phrase|wd)s?|pwd|passwort|kennwort|contrase\u00f1a|mot de passe|wachtwoord|senha|(?:api|access|secret|private|license)[ -]?keys?)(?![\p{L}\p{N}])/iu
/** What follows such a word when no secret does: the sentence ends or goes on ("password manager", "my password for the bank"). */
const NO_VALUE =
  /^(?:\s*[.,;?!)]|\s*$|\s+(?:managers?|reset|rules?|policy|page|screen|field|for|to|on|in|at|of|from|with|and|or|but|so|if|when|that|again|does|doesn['\u2019]t|not)\b)/i
/** Words that name a secret only with a value after them: "PIN is 8841", "code: 482913". */
const VALUE_WORD =
  /(?<![\p{L}\p{N}])(?:pin|code|key|token|secret)(?![\p{L}\p{N}])(?=\s*(?:[:=]|(?:is|was|ist)\s+\S*\d|(?:\S+\s+){0,3}?\S*\d{4}))/iu
const SIGN_IN_LINK =
  /\b(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?\/\S*(?:log-?in|sign-?in|magic|auth|verif|token|reset|invite|confirm|code)/i

/** The line, or the one before it, says a password, PIN or code, or holds a sign-in link. It may be wrong about a harmless line. */
function saysSecret(line: string, i: number, all: readonly string[]): boolean {
  if (VALUE_WORD.test(line) || SIGN_IN_LINK.test(line)) return true
  const m = SECRET_WORD.exec(line)
  if (!m) return false
  const after = line.slice(m.index + m[0].length)
  if (!NO_VALUE.test(after) || /[:=\d]|\s(?:is|was|ist)\s/i.test(after)) return true
  if (!after.trim() && all.slice(i + 1).some((l) => l.trim())) return true // the value may be on the next line
  return /^(?!\s*(?:what|where|how|which|who|when|why)\b).*\s(?:is|was)\s/i.test(line.slice(0, m.index)) // "x is my password"
}

/** A link as its host, and no long number (a card, a phone). A day such as 2026-12-24 stays. */
const withoutLongNumbers = (text: string): string =>
  text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@]*@)?([^\s/?#:]*)\S*/gi, '$1')
    .replace(/(?<![\w.@-])((?:[\w-]+\.)+[a-z]{2,})\/\S+/gi, '$1')
    .replace(/\(?\d(?:[ .()-]{0,2}\d){5,}/g, (n) => (/^\d{4}-\d\d-\d\d$/.test(n) ? n : ''))
    .replace(/^\s*[\d\s.-]+$/, '')

/**
 * The start of a message as a thread may be named from it: without the usual kinds of keys and passwords, whole or in pieces (cut
 * short, broken apart, inside a web address). It may drop a word too many: a name can do without it. '' when nothing readable is left,
 * and when the message says a password, a PIN or a code: such a thread keeps its general name.
 */
export function withoutKeys(text: string): string {
  if (text.slice(0, NAMED_FROM).split(/\r?\n/).some(saysSecret)) return ''
  // a run the limit cuts through goes whole: it could be the start of a key
  let rest = text.length > NAMED_FROM ? text.slice(0, NAMED_FROM).replace(/[A-Za-z0-9_.-]+$/, '') : text
  // invisible characters inside a run would hide a key here and be gone from the name later
  rest = rest.replace(/(?<=[A-Za-z0-9_.-])\p{Cf}+(?=[A-Za-z0-9_.-])/gu, '')
  // before redact(): it would mask the first piece of a broken key and leave the others with nothing to tell them by
  rest = withoutBrokenKeys(withoutKeyBlocks(rest.split('\n')).join('\n'))
  rest = loneKeys(spokenPasswords(redact(rest))).replaceAll('[redacted]', '')
  for (let key = findPastedKey(rest); key; key = findPastedKey(rest)) rest = key.rest
  rest = rest.replace(/[A-Za-z0-9_.-]{16,}/g, (run) => (maybeKey(run) ? '' : run))
  rest = withoutLongNumbers(rest).replace(/[<>]/g, ' ')
  return rest === text || /[\p{L}\p{N}]/u.test(rest) ? rest : ''
}
