// "Does this file look like it holds keys or passwords?" We err on refusing, but plain prose and code are let through.
// The answer is a list of fixed reason words; the matched text is never kept. Text is normalised first (NFKD, marks and
// zero-width characters removed, common Cyrillic/Greek look-alikes folded) so invisible or look-alike characters do not
// hide anything. Every pattern here is bounded (no unbounded nested repeats); long lines are scanned in overlapping
// windows, never skipped.
//
// Deliberately NOT caught (see the README): other languages' words for password, netrc lines, struck-through or
// dataview-style fields, `mysql -pX`, letter-spaced words, bare 32/40-digit hex, UUIDs, unlabelled words, base64 of
// short phrases. IBAN, SSN, card and account numbers are not refused either; accountLike() lets the report count them.

export type SecretReason = 'private_key' | 'token_prefix' | 'connection_string' | 'credential_line' | 'high_entropy' | 'card_number';
const ORDER: SecretReason[] = ['private_key', 'token_prefix', 'connection_string', 'credential_line', 'high_entropy', 'card_number'];

const CONFUSABLES: Record<string, string> = {
  // Cyrillic
  '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0445': 'x', '\u0443': 'y', '\u0456': 'i', '\u0455': 's',
  '\u0458': 'j', '\u043a': 'k', '\u043c': 'm', '\u0442': 't', '\u043d': 'h', '\u0432': 'b', '\u0501': 'd', '\u04bb': 'h',
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041a': 'K', '\u041c': 'M', '\u041d': 'H', '\u041e': 'O', '\u0420': 'P',
  '\u0421': 'C', '\u0422': 'T', '\u0425': 'X', '\u0406': 'I', '\u0405': 'S',
  // Greek
  '\u03bf': 'o', '\u03b1': 'a', '\u03c1': 'p', '\u03bd': 'v', '\u03b9': 'i', '\u03ba': 'k', '\u03c4': 't', '\u03b5': 'e', '\u03c5': 'u',
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0397': 'H', '\u0399': 'I', '\u039a': 'K', '\u039c': 'M', '\u039d': 'N', '\u039f': 'O',
  '\u03a1': 'P', '\u03a4': 'T', '\u03a7': 'X',
};
const CONFUSABLE_RE = /[\u0370-\u03ff\u0400-\u052f]/;

export function normalise(t: string): string {
  return t.normalize('NFKD').replace(/\p{M}/gu, '').replace(/\p{Cf}/gu, '');
}
export const fold = (t: string): string => t.replace(/[\u0370-\u03ff\u0400-\u052f]/g, (ch) => CONFUSABLES[ch] ?? ch);

const LINE_BREAK = /\r\n?|\n|\u2028|\u2029/;
const WINDOW = 4000;
const STEP = 3000; // windows overlap by 1000 characters, more than any token or keyword-and-value we look for

// ------------------------------------------------------------------ whole-text patterns
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----/;

const TOKENS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,512}/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{16,256}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,256}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,256}/,
  /\bxox[a-z]-[A-Za-z0-9-]{10,256}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\beyJ[A-Za-z0-9_-]{8,512}\.eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{5,512}/,
  /\bAGE-SECRET-KEY-1[0-9A-Z]{40,128}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\bglpat-[A-Za-z0-9_-]{20}/,
  /\bwhsec_[A-Za-z0-9]{16,256}/,
  /\bshp(?:at|ca|pa|ss)_[a-f0-9]{32}\b/,
  /\bdop_v1_[a-f0-9]{64}\b/,
  /\bSK[0-9a-f]{32}\b/,
  /\bkey-[0-9a-f]{32}\b/,
  /discord(?:app)?\.com\/api\/webhooks\/\d{6,25}\/[\w-]{20,128}/,
  /hooks\.slack\.com\/services\/T[A-Z0-9]{6,20}\/B[A-Z0-9]{6,20}\/[A-Za-z0-9]{16,64}/,
  /\b(?:bot)?\d{8,10}:AA[\w-]{33}\b/, // Telegram bot token
  /hooks\.zapier\.com\/hooks\/catch\/\d{3,12}\/[A-Za-z0-9]{5,40}/,
  /hook\.(?:[a-z0-9]{2,6}\.)?(?:make|integromat)\.com\/[a-z0-9]{20,64}/,
  /\.webhook\.office\.com\/webhookb2\/[0-9a-f-]{20,40}@[0-9a-f-]{20,40}\/IncomingWebhook\/[0-9a-f]{20,40}\/[0-9a-f-]{20,40}/i,
  /outlook\.office(?:365)?\.com\/webhook\/[0-9a-f-]{20,40}@[0-9a-f-]{20,40}\/IncomingWebhook\/[0-9a-f]{20,40}\/[0-9a-f-]{20,40}/i,
];

// scheme://user:password@host, the password may hold a / ; the user may hold one @ (smtp://a@b:pw@host)
const CONN = /\b[a-z][a-z0-9+.-]{1,20}:\/\/([^\s:/@]{0,80}(?:@[^\s:/@]{1,80})?):([^\s]{1,200})@[^\s@]/gi;
const connPasswordIsReal = (p: string): boolean => !/^(?:<.*>|\{.*\}|\$.*|\*+|x+|\d+(?:\/.*)?)$/i.test(p); // not a placeholder, not "host:8080/path@x"

// ------------------------------------------------------------------ credential lines
// kinds: strong = any real value counts; weak = the value must look like a credential (letters and digits, or long);
// pin = digits; phrase = several words are fine.
const KEYWORDS = new RegExp(String.raw`(?:` + [
  String.raw`(?<strong>pass(?:word|wd|phrase|code|key)s?(?![a-z])|(?:pass|pw|pwd|creds?|credentials?)s?(?![a-z]))`,
  String.raw`(?<pin>(?:pin(?:[ _-]?code)?|(?:door|alarm|gate|entry|access)[ _-]?code|cvv2?|cvc2?|security[ _-]?code)s?(?![a-z]))`,
  String.raw`(?<phrase>(?:seed[ _-]?phrase|mnemonic|recovery[ _-]?(?:phrase|codes?|keys?)|backup[ _-]?codes?|totp(?:[ _-]?secret)?|otp[ _-]?secret)s?(?![a-z]))`,
  String.raw`(?<weak>(?:(?:api|auth|license|licence|wifi|wi-fi|encryption|signing|consumer|account|access|master|client|private|secret|ssh|gpg)[ _-]?keys?|(?:access|auth|bearer|refresh|api)[ _-]?tokens?|tokens?|secrets?|seed)(?![a-z]))`,
].join('|') + String.raw`)`, 'g');

/** Where the labels are ("seed phrase", "api key", DB_PASS) in a line already normalised (`norm`) and lower-cased with the same length (`lower`): start, end, kind. */
export function keywordSpans(norm: string, lower: string): { start: number; end: number; kind: string }[] {
  const out: { start: number; end: number; kind: string }[] = [];
  const re = new RegExp(KEYWORDS.source, 'g');
  for (let m = re.exec(lower); m; m = re.exec(lower)) {
    if (m[0] === '') { re.lastIndex++; continue; }
    out.push({ start: m.index, end: m.index + m[0].length, kind: Object.entries(m.groups ?? {}).find(([, v]) => v !== undefined)![0] });
  }
  const env = new RegExp(ENV_NAME.source, 'g');
  for (let m = env.exec(norm); m; m = env.exec(norm)) {
    const suffix = ENV_SUFFIX.find(([x]) => m[0].endsWith(x));
    if (suffix) out.push({ start: m.index, end: m.index + m[0].length, kind: suffix[1] });
  }
  return out;
}

const STOP = new Set(['string', 'str', 'number', 'int', 'integer', 'boolean', 'bool', 'text', 'any', 'object', 'void', 'null', 'undefined',
  'true', 'false', 'none', 'nil', 'tbd', 'todo', 'redacted', 'removed', 'hidden', 'unknown', 'empty', 'blank', 'required', 'optional',
  'example', 'placeholder', 'stored', 'secret', 'n/a', 'na', 'yes', 'no', 'see', 'ask', 'manager', 'vault']);
// Words that start a sentence rather than a value: "Password: please ask the office", "creds: borrowed from Tom".
const STARTERS = new Set(['please', 'ask', 'see', 'stored', 'kept', 'held', 'use', 'using', 'contact', 'call', 'email', 'check', 'change', 'reset', 'set',
  'same', 'shared', 'given', 'sent', 'via', 'from', 'in', 'on', 'at', 'the', 'a', 'an', 'to', 'for', 'is', 'are', 'not', 'never', 'always', 'only', 'managed',
  'handled', 'required', 'optional', 'depends', 'varies', 'we', 'you', 'i', 'it', 'this', 'that', 'our', 'your', 'my', 'per', 'with', 'by', 'will', 'can',
  'must', 'should', 'do', 'does', 'no', 'yes', 'minimum', 'maximum', 'min', 'max', 'between', 'length', 'at', 'every', 'each', 'when', 'if', 'none', 'n/a']);
const CODE_LIKE = /^(?:[A-Za-z_$][\w$.]*\(|(?:process\.env|os\.environ|os\.getenv|env\.|getenv|this\.|self\.|config\.|settings\.|secrets\.|vault\.)|[A-Za-z_][\w.]*\[)/;

/** What the importer puts where it took a secret out. A value that is exactly this is not a secret, and neither is a line where nothing letter- or digit-like follows it (more
 *  markers and punctuation only). Anything real after it ("MARK / Winter2023!q", "MARK -hunter22") is looked at as usual, so a second value is never let through. */
export const REMOVED_MARK = '[secret removed on import]';
const MARK_LEAD = /^["'`]?\[secret removed on import\]["'`]?/;
const MARK_ALL = /\[secret removed on import\]/g;
export function markerOnly(rest: string): boolean {
  const r = rest.trim();
  return MARK_LEAD.test(r) && !/[\p{L}\p{N}]/u.test(r.replace(MARK_ALL, ''));
}

function placeholder(v: string, rest: string): boolean {
  if (markerOnly(rest) || markerOnly(v)) return true;
  if (/^<[^<>]*>/.test(rest) && rest.includes('>')) return true; // <your password here>
  // $NAME in capitals is an environment name; $ummer2024 is a value
  return /^(?:<[^<>]*>|\[[^[\]]*\]|\{\{.*\}\}|\$\{[^}]*\}|%[A-Z_]+%)$/i.test(v) || /^\$[A-Z_][A-Z0-9_]*$/.test(v)
    || /^[x*\u2022\u00b7._#?\u2013\u2014-]+$/i.test(v);
}

const trimEnd = (v: string): string => v.replace(/[\s"'`,;:.)\]}>*]+$/, '');
const hasDigitOrSymbol = (v: string) => /[\d!-/:-@[-`{-~]/.test(v.replace(/[.,;:!?)\]}>"'`*]+$/, ''));
/** A sentence, not a value: starts with an everyday word (or an -ed/-ing word) and goes on for at least two more. */
const sentence = (words: string[]): boolean => words.length >= 3 && (STARTERS.has(words[0].toLowerCase()) || /^[a-z]{4,}(?:ed|ing)$/.test(words[0]));
const bareKeyword = (kw: string) => /^passs?$/.test(kw);
const STOPWORDS = new Set(['in', 'the', 'and', 'a', 'an', 'of', 'to', 'for', 'on', 'at', 'is', 'it', 'or', 'by', 'with', 'be', 'are', 'was', 'we', 'you', 'your', 'my', 'our', 'this', 'that', 'from', 'not', 'no', 'as', 'if', 'so', 'but', 'do', 'does']);
/** A seed phrase or passphrase: 4 or more short lowercase words with no stop word after the first, or 12-24 lowercase words. */
function wordPhrase(words: string[]): boolean {
  if (words.length < 4 || words.length > 24 || !words.every((w) => /^[a-z]{2,10}$/.test(w))) return false;
  return words.length >= 12 || words.slice(1).every((w) => !STOPWORDS.has(w));
}

/** Does this value, after a keyword of `kind`, look like a credential? weakSep: after "is", a dash, a tab, spaces. */
function realValue(kind: string, rawValue: string, rest: string, weakSep: boolean, kw = ''): boolean {
  const mk = MARK_LEAD.exec(rest);
  if (mk) { // the marker, then something: only the something is judged, and it is judged strictly (a second value must not slip through)
    if (markerOnly(rest)) return false;
    const after = rest.slice(mk[0].length).replace(MARK_ALL, ' ');
    return after.split(/[\s,;:()<>"'`|\\/]+/).slice(0, 60).some((tok) => {
      const t = trimEnd(tok.replace(/^[^\p{L}\p{N}]+/u, ''));
      return t.length >= 3 && !STOP.has(t.toLowerCase()) && !CODE_LIKE.test(t) && (kind === 'weak' || kind === 'pin' ? /\d/.test(t) || t.length >= 20 : true);
    });
  }
  if (kind === 'pin') {
    const digits = rest.trim().match(/^\d[\d ]{1,10}\d(?![\d])/)?.[0].replace(/ /g, '') ?? trimEnd(rest.trim().split(/\s/)[0]);
    return /^\d{3,8}$/.test(digits) && (digits.length >= 4 || /cvv|cvc|security/.test(kw));
  }
  if (rest.startsWith('[') && /["']/.test(rest)) { // a JSON array of strings: any real string counts
    for (const m of rest.slice(0, 400).matchAll(/["']([^"'\]]{3,200})["']/g)) if (!placeholder(m[1], m[1]) && !STOP.has(m[1].toLowerCase()) && !CODE_LIKE.test(m[1])) return true;
    return false;
  }
  if ((kind === 'phrase' || /^passphrase/.test(kw)) && wordPhrase(rest.trim().replace(/\.$/, '').split(/\s+/))) return true;
  const value = trimEnd(rawValue);
  if (value.length < 3) return false;
  if (placeholder(value, rest) || placeholder(rawValue, rest) || STOP.has(value.toLowerCase())) return false;
  if (CODE_LIKE.test(value)) return false;
  if (kind === 'weak') return value.length >= 20 || (value.length >= 6 && /[A-Za-z]/.test(value) && /\d/.test(value));
  if (value.length < 4) return false;
  if (weakSep) return hasDigitOrSymbol(value);
  // bare "pass": a value only when it ends the line ("pass: 123456"); "We pass: 2024 budget" is a sentence
  if (bareKeyword(kw) && rest.trim().split(/\s+/).length > 1 && !(value.length >= 8 || (/[A-Za-z]/.test(value) && /\d/.test(value)) || /[^A-Za-z0-9]/.test(value.replace(/[.,;:!?]+$/, '')))) return false;
  if (kind === 'phrase') return !sentence(rest.trim().split(/\s+/));
  // strong keyword after a colon or equals sign: any value, unless it reads as a sentence
  return !sentence(rest.trim().split(/\s+/));
}

/** Value after the keyword that ends at `i`, or null when there is no separator. */
function afterKeyword(line: string, i: number, kind: string): { value: string; rest: string; weakSep: boolean } | null {
  let j = i;
  while (j < line.length && line.charCodeAt(j) >= 48 && line.charCodeAt(j) <= 57 && j - i < 3) j++; // password1:
  // a qualifier: "(Webmail)" or "for Webmail"
  const q = /^[ \t]*\([^)\r\n]{1,40}\)|^[ \t]+(?:for|of|to|on|at)[ \t]+[^:=\r\n]{1,40}?(?=[ \t]*[:=])/.exec(line.slice(j, j + 100));
  if (q) j += q[0].length;
  let emphasis = false;
  while (j < line.length && '*_~`"\')]'.includes(line[j])) { if (line[j] === '*' || line[j] === '_') emphasis = true; j++; }
  const head = line.slice(j, j + 12);
  let weakSep = false;
  const m = /^[ \t]*(?::=|=>|->|::|[:=|])/.exec(head);
  if (m) j += m[0].length;
  else {
    const w = /^(?:[ \t]+(?:is|was)[ \t]+|[ \t]+[-\u2013\u2014][ \t]+|[ \t]*\t[ \t]*|[ \t]{2,}|[ \t]*(?=<))/.exec(head + line.slice(j + 12, j + 14));
    const single = emphasis && /^[ \t]/.test(head) ? /^[ \t]+/.exec(head) : null; // **Password** hunter22
    const sep = w ?? single;
    if (!sep || sep[0] === '') return null;
    weakSep = true;
    j += sep[0].length;
  }
  while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
  while (j < line.length && '"\'`'.includes(line[j])) j++;
  if (line.startsWith('**', j)) j += 2;
  while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
  const rest = MARK_LEAD.test(line.slice(j, j + 40)) ? line.slice(j) : line.slice(j, j + 200); // after the marker the whole line is read
  const value = /^[^\s]{1,200}/.exec(rest)?.[0] ?? '';
  return value === '' ? null : { value, rest, weakSep };
}

const TABLE_RULE_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*){0,40}\|?\s*$/;
const tableRule = (l: string): boolean => l.length <= 2000 && TABLE_RULE_RE.test(l); // the length cap keeps the \s* runs cheap

const ENV_NAME = /\b[A-Z][A-Z0-9_]{1,80}(?=[ \t]*(?::=|=|:))/g;
const ENV_SUFFIX: [string, string][] = [['_PASSWORD', 'strong'], ['_PASSWD', 'strong'], ['_PASSCODE', 'strong'], ['_PWD', 'strong'], ['_PASS', 'strong'],
  ['_SECRET_ACCESS_KEY', 'weak'], ['_SECRET', 'weak'], ['_TOKEN', 'weak'], ['_KEY', 'weak']];

/** A keyword starts a word: after a non-letter, or at a camelCase hump (clientSecret). */
function boundary(line: string, i: number): boolean {
  if (i === 0) return true;
  const prev = line[i - 1];
  return !/[A-Za-z]/.test(prev) || (/[a-z]/.test(prev) && /[A-Z]/.test(line[i]));
}

/** One window of one line, no neighbours. */
function credentialInLine(line: string, lower: string): boolean {
  KEYWORDS.lastIndex = 0;
  for (let m = KEYWORDS.exec(lower); m; m = KEYWORDS.exec(lower)) {
    const kind = Object.entries(m.groups ?? {}).find(([, v]) => v !== undefined)![0];
    const end = m.index + m[0].length;
    if (!/^pass(?:word|wd|phrase)/.test(m[0]) && !boundary(line, m.index)) continue;
    // <password>value</password>
    if (lower[m.index - 1] === '<' && lower[end] === '>') {
      const v = /^[^<]{1,200}/.exec(line.slice(end + 1))?.[0] ?? '';
      if (v && realValue(kind, v, v, false, m[0])) return true;
      continue;
    }
    const got = afterKeyword(line, end, kind);
    if (got && realValue(kind, got.value, got.rest, got.weakSep, m[0])) return true;
  }
  // FOO_API_KEY=..., DB_PASS=...
  ENV_NAME.lastIndex = 0;
  for (let m = ENV_NAME.exec(line); m; m = ENV_NAME.exec(line)) {
    const suffix = ENV_SUFFIX.find(([s]) => m[0].endsWith(s));
    if (!suffix) continue;
    const got = afterKeyword(line, m.index + m[0].length, suffix[1]);
    if (got && realValue(suffix[1], got.value, got.rest, got.weakSep)) return true;
  }
  let a = /\bauthorization[ \t]*[:=][ \t]*(?:basic|bearer)[ \t]+([^\s"']{8,200})/i.exec(line);
  if (a && !placeholder(a[1], a[1]) && !CODE_LIKE.test(a[1])) return true;
  a = /\bcurl\b[^\n]{0,300}?[ \t](?:-u|--user)[ \t]+["']?[^\s"':]{1,80}:([^\s"']{1,200})/i.exec(line);
  if (a && !placeholder(a[1], a[1]) && !CODE_LIKE.test(a[1])) return true;
  a = /(?:^|[ \t])--(?:password|passwd|pass|token|secret|api-key|apikey)(?:[ \t]+|=)(["']?)([^\s"'-][^\s"']{0,200})/i.exec(line);
  if (a && realValue('strong', a[2], a[2], false)) return true;
  a = /\blogins?[ \t]*[:=][ \t]*\S{1,80}[ \t]+\/[ \t]+(\S{1,200})/i.exec(line);
  if (a && a[1].length >= 4 && hasDigitOrSymbol(a[1]) && !placeholder(a[1], a[1])) return true;
  return false;
}

// ------------------------------------------------------------------ keyword at the end of a line, value below; tables
const KEYWORD_END = new RegExp(`(?<![a-z])(?:${KEYWORDS.source})$`);
const KEYWORD_START = new RegExp(`^(?:${KEYWORDS.source})`);
const RANK: Record<string, number> = { strong: 4, phrase: 3, pin: 2, weak: 1, barepass: 0 };
const kindCache = new Map<string, string | null>();

/** Does this text (a heading, a label, a table header cell) end in a credential keyword? Returns the kind. */
function endsWithKeyword(text: string): string | null {
  const hit = kindCache.get(text);
  if (hit !== undefined) return hit;
  const t = text.toLowerCase().replace(/\s*\([^)]{0,40}\)[\s:*_]*$/, '').replace(/[\s:>|*_~`"')\]\u2013-]+$/, '').replace(/^[#>\s*_~`"'[(-]+/, '');
  let kind: string | null = null;
  if (t.length > 0 && t.length <= 120) {
    const parts = t.split(/\s*(?:\/|,|&|\band\b)\s*/); // "Password / PIN", "Passwords and codes"
    for (const part of parts) {
      const m = KEYWORD_END.exec(part);
      const k = m ? (bareKeyword(m[0]) ? 'barepass' : Object.entries(m.groups ?? {}).find(([, v]) => v !== undefined)![0]) : null;
      if (k && (!kind || RANK[k] > RANK[kind])) kind = k;
    }
    // "Password for Webmail", "Seed phrase of the old wallet": the keyword, then a few words, nothing else
    if (!kind) {
      const m = KEYWORD_START.exec(t);
      if (m && /^[ _-]?(?:for|of|to|on|at)[ \t]+[^:=|]{1,40}$/.test(t.slice(m[0].length).replace(/^s?/, ''))) kind = Object.entries(m.groups ?? {}).find(([, v]) => v !== undefined)![0];
    }
  }
  if (kindCache.size > 5000) kindCache.clear();
  kindCache.set(text, kind);
  return kind;
}

const FENCE = /^[ \t]*(?:```|~~~)/;
const isListItem = (l: string) => /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+/.test(l);

/**
 * One line (or table cell) that stands for a credential under a keyword of `kind`: a list item, a code, a quoted value,
 * digits in groups, "label: value", "label - value", "label / value", numbered words of a seed phrase, or (only close under a
 * strong keyword) a lone lowercase word. `plainOk`: this is one of the first lines below the keyword.
 */
/** Under a bare "pass": one word with letters and a digit or symbol (hunter22), not 120, yes or "Epic 2024". */
function barepassValue(t: string): boolean {
  const v = t.replace(/^["'`*_]+|["'`*_,;.:]+$/g, '');
  return /^\S{3,200}$/.test(v) && /[A-Za-z]/.test(v) && (/\d/.test(v) || /[^A-Za-z0-9]/.test(v)) && !placeholder(v, v) && !STOP.has(v.toLowerCase()) && !CODE_LIKE.test(v);
}

function valueLine(kind: string, raw: string, plainOk: boolean): boolean {
  const marked = /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+/.test(raw) || /^[ \t]*\d{1,3}[ \t]+[a-z]/.test(raw);
  let t = raw.trim().replace(/^(?:[-*+]|\d{1,3}[.)]|\d{1,3}(?=[ \t]+[a-z]))[ \t]+(?:\[[ x]\][ \t]+)?/, '').replace(/^["'`*_]+|["'`*_,;}]+$/g, '').trim();
  if (t === '' || t.length > 200) return false;
  if (kind === 'barepass') { const bs = /^.{1,60}?[ \t]*(?::|[-\u2013\u2014]|\/|=)[ \t]+(\S{1,200})$/.exec(t); return barepassValue(bs ? bs[1] : t); }
  if (kind === 'phrase') {
    if (/^[a-z]{3,10}(?: [a-z]{3,10}){7,23}$/.test(t)) return true;
    if (marked && /^[a-z]{3,10}$/.test(t)) return true; // numbered words
  }
  if (/^\d{4}(?: \d{4})+$/.test(t)) return true; // groups of digits
  const sep = /^.{1,60}?[ \t]*(?::|[-\u2013\u2014]|\/|=)[ \t]+(\S{1,200})$/.exec(t); // "Webmail: x", "Bank - x", "Wifi / x"
  if (sep) t = sep[1].replace(/^["'`]+|["'`,;]+$/g, '');
  else if (/\s/.test(t)) return false;
  if (t === '') return false;
  if (kind === 'phrase' && /^[A-Za-z0-9-]{6,}$/.test(t) && !STOP.has(t.toLowerCase())) return true; // a recovery or backup code
  if (realValue(kind === 'phrase' ? 'weak' : kind, t, t, true)) return true;
  if (kind === 'strong' && t.length >= 4 && hasDigitOrSymbol(t) && !placeholder(t, t) && !CODE_LIKE.test(t) && !STOP.has(t.toLowerCase())) return true;
  return kind === 'strong' && plainOk && /^[a-z]{6,40}$/.test(t) && !STOP.has(t) && !STARTERS.has(t);
}

/** A table cell: with a strong keyword header any value that is not a placeholder or a sentence counts. */
function cellValue(kind: string, raw: string): boolean {
  const t = raw.replace(/\\\|/g, '|').replace(/^[\s*_`]+|[\s*_`]+$/g, '');
  if (t === '' || t.length > 200) return false;
  if (kind === 'barepass') return barepassValue(t);
  if (kind === 'pin') return /^\d[\d ]{1,10}\d$/.test(t) && t.replace(/ /g, '').length >= 3 && t.replace(/ /g, '').length <= 8;
  if (kind === 'weak' || placeholder(t, t) || STOP.has(t.toLowerCase()) || CODE_LIKE.test(t)) return kind === 'weak' ? realValue('weak', t, t, true) : false;
  if (t.length < 3) return false;
  return !sentence(t.split(/\s+/));
}

const splitCells = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/, 200);

function multiLine(lines: string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 2000) continue;
    // table whose header cell is a keyword: any real value in that column
    if (line.includes('|') && i + 1 < lines.length && tableRule(lines[i + 1])) {
      const kinds = splitCells(line).map((c) => endsWithKeyword(c));
      if (kinds.some((k) => k !== null)) {
        const rows: string[][] = [];
        for (let r = i + 2; r < lines.length && rows.length < 500 && lines[r].includes('|') && lines[r].length <= 2000; r++) rows.push(splitCells(lines[r]));
        for (const row of rows) for (let c = 0; c < row.length && c < kinds.length; c++) if (kinds[c] !== null && cellValue(kinds[c]!, row[c])) return true;
      }
      continue;
    }
    // a line that ends in a keyword (heading, "Password:", "password: >-", "Password for Webmail"): look at what follows
    const kind = endsWithKeyword(line) ?? (/^[^:=]{0,60}[:=][ \t]*(?:>-?|\|-?)?[ \t]*$/.test(line) ? endsWithKeyword(line.replace(/[:=][ \t]*(?:>-?|\|-?)?[ \t]*$/, '')) : null);
    if (!kind) continue;
    const keyLevel = /^(#{1,6})[ \t]/.exec(line)?.[1].length ?? 0;
    let seen = 0;
    let prose = 0;
    for (let r = i + 1; r < lines.length && seen < 12; r++) {
      const l = lines[r];
      if (l.trim() === '' || FENCE.test(l)) continue;
      seen++;
      const h = /^(#{1,6})[ \t]/.exec(l);
      if (h) { if (keyLevel > 0 && h[1].length > keyLevel) continue; break; } // a deeper heading is part of the section; any other ends it
      if (valueLine(kind, l, seen <= 3)) return true;
      if (!isListItem(l) && !/^[ \t]/.test(l) && ++prose > 2) break; // skip a line or two of prose, not a page of it
    }
  }
  return false;
}

// ------------------------------------------------------------------ high entropy
// Text inside a URL (also a markdown link target that has a scheme) is not judged by how random it looks: it is refused only when a field called
// token / key / sig / signature / secret / auth / code (a query or fragment parameter, or the path segment before it) holds a
// credential-looking value, or it is a webhook URL (those are in TOKENS). Elsewhere a long token is split on - _ / . and is
// secret-like only when some piece is 16+ characters with mixed case and digits that jump between classes the way random text
// does (joined words and CamelCase do not), when it is one random-looking piece, or when it sits next to such a field name.
const FIELD_NAME = /(?:token|key|sig|signature|secret|auth|code|password|passwd|pwd|credential)s?$/;
const FIELD_BEFORE = /(?:token|key|secret|signature|sig|auth|password|passwd|credential|bearer)s?["'\s:=]{0,8}$/i;
const URL_RE = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,20}:\/\/[^\s<>()"'`[\]{}|^]{1,2000}/gi; // the lookbehind: only start at the start of a word

const credentialValue = (v: string): boolean => v.length >= 16 && /[A-Za-z]/.test(v) && /\d/.test(v);

function urlRefused(u: string): boolean {
  const m = /^[a-z][a-z0-9+.-]{1,20}:\/\/[^/?#]*(.*)$/i.exec(u);
  const rest = m ? m[1] : u;
  const path = rest.split(/[?#]/, 1)[0];
  for (const kv of rest.slice(path.length).split(/[?&#;]/)) {
    const eq = kv.indexOf('=');
    if (eq > 0 && FIELD_NAME.test(kv.slice(0, eq).toLowerCase()) && credentialValue(kv.slice(eq + 1))) return true;
  }
  const segs = path.split('/');
  for (let i = 1; i < segs.length; i++) if (FIELD_NAME.test(segs[i - 1].toLowerCase()) && credentialValue(segs[i])) return true;
  return false;
}

function wordLike(run: string): boolean {
  let words = 0;
  let total = 0;
  for (const piece of run.split(/[-_/.+=]+/)) {
    total += piece.length;
    if (piece.length >= 3 && /^(?:[a-z]+|[A-Z][a-z]+|[A-Z]+)$/.test(piece) && /[aeiouAEIOU]/.test(piece)) words += piece.length;
  }
  return total > 0 && words / total >= 0.6;
}
function shannon(s: string): number {
  const f = new Map<string, number>();
  for (const ch of s) f.set(ch, (f.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of f.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
}
const cls = (c: string): number => (c >= 'a' && c <= 'z' ? 0 : c >= 'A' && c <= 'Z' ? 1 : c >= '0' && c <= '9' ? 2 : 3);
/** Share of neighbouring characters that change class (lower, upper, digit, other): about 0.6 for random base62, about 0.2 for joined words. */
function changeRate(s: string): number {
  if (s.length < 2) return 0;
  let n = 0;
  for (let i = 1; i < s.length; i++) if (cls(s[i]) !== cls(s[i - 1])) n++;
  return n / (s.length - 1);
}

/** Random base62 of n characters has Shannon entropy of about 4.5 (n=40) to 4.9 (n=64); joined words stay near 4.0. */
const entropyFloor = (n: number): number => (n >= 40 ? 4.4 : 4.2);

function secretLikeRun(run: string, before: string): boolean {
  const core = run.replace(/=+$/, '');
  if (core.length < 32) return false;
  if (/^[0-9a-fA-F]+$/.test(core)) return core.length > 40; // sha1 (40) and md5 (32) are fine
  const hasDigit = /\d/.test(core);
  if (!hasDigit || !/[A-Za-z]/.test(core)) return false;
  if (FIELD_BEFORE.test(before) && core.length >= 24) return true; // next to a key / token / secret / signature / auth field name
  const alnum = core.replace(/[-_/.]+/g, '');
  const mixed = /[a-z]/.test(alnum) && /[A-Z]/.test(alnum);
  if (!/[-_/.]/.test(core)) {
    // one piece: random-looking
    if (mixed) return shannon(alnum) >= entropyFloor(alnum.length) && changeRate(alnum) >= 0.45;
    // lowercase (or uppercase) and digits: words overlap with random text up to about 40 characters, so only longer ones count
    return alnum.length >= 40 && shannon(alnum) >= 4.3 && changeRate(alnum) >= 0.3 && (alnum.match(/\d/g)!.length / alnum.length) >= 0.12;
  }
  for (const piece of core.split(/[-_/.]+/)) {
    if (piece.length >= 16 && /[a-z]/.test(piece) && /[A-Z]/.test(piece) && /\d/.test(piece) && changeRate(piece) >= 0.4) return true;
  }
  return mixed && changeRate(alnum) >= 0.45 && shannon(alnum) >= entropyFloor(alnum.length) && !wordLike(core);
}

const SSH_PUBLIC = /(?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-nistp\d+|sk-ssh-ed25519@openssh\.com)[ \t]+$/;
const DATA_URI = /base64,$/;
const DIGEST_LABEL = /(?:sha-?(?:2|256|384|512)|hash|digest|checksum|sums?)\b/i;
/** Runs that are known not to be secrets: an SSH public key, an inline image, a labelled SHA digest. */
function benignRun(text: string, at: number, run: string): boolean {
  const before = text.slice(Math.max(0, at - 40), at);
  if (SSH_PUBLIC.test(before) || DATA_URI.test(before)) return true;
  return /^[0-9a-fA-F]+$/.test(run) && [64, 96, 128].includes(run.length) && DIGEST_LABEL.test(before);
}

/** 'url': a credential-looking field in a URL. 'other': a random-looking token elsewhere. null: nothing found. */
export function highEntropyShape(text: string): 'url' | 'other' | null {
  let shape: 'url' | null = null;
  const blank = (u: string): string => ' '.repeat(u.length);
  const stripped = text
    .replace(URL_RE, (u) => { if (urlRefused(u)) shape = 'url'; return blank(u); }); // markdown link targets with a scheme are URLs too; a target without one is ordinary text
  if (shape) return shape;
  for (const m of stripped.matchAll(/[A-Za-z0-9+/=_.-]{32,}/g)) {
    const lineStart = stripped.lastIndexOf('\n', m.index) + 1;
    const before = stripped.slice(Math.max(lineStart, m.index - 60), m.index);
    if (benignRun(stripped, m.index, m[0])) continue;
    if (secretLikeRun(m[0], before)) return 'other';
  }
  return null;
}

// ------------------------------------------------------------------ account and ID numbers (counted, never refused)
function luhn(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = d.charCodeAt(d.length - 1 - i) - 48;
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}
function issuerOk(d: string): boolean {
  if (/^4/.test(d)) return d.length === 16 || d.length === 13;
  if (/^(?:5[1-5]|2(?:2[2-9]|[3-6]\d|7[01]|720))/.test(d)) return d.length === 16;
  if (/^3[47]/.test(d)) return d.length === 15;
  if (/^(?:6011|65|64[4-9])/.test(d)) return d.length === 16;
  if (/^35/.test(d)) return d.length === 16;
  if (/^(?:36|38|30[0-5])/.test(d)) return d.length === 14;
  return false;
}
const CARDS = [/(?<!\d)\d{13,16}(?!\d)/g, /(?<!\d)\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?!\d)/g, /(?<!\d)\d{4}([ -])\d{6}\1\d{5}(?!\d)/g];
const cardsIn = (text: string): boolean => CARDS.some((re) => [...text.matchAll(re)].some((m) => { const d = m[0].replace(/\D/g, ''); return issuerOk(d) && luhn(d); }));
function ibanOk(s: string): boolean {
  const t = s.replace(/ /g, '');
  if (t.length < 15 || t.length > 34) return false;
  let rem = 0;
  for (const ch of t.slice(4) + t.slice(0, 4)) { const v = ch >= 'A' ? ch.charCodeAt(0) - 55 : ch.charCodeAt(0) - 48; rem = (v > 9 ? rem * 100 + v : rem * 10 + v) % 97; }
  return rem === 1;
}
const IBAN = /(?<![A-Z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?(?![A-Z0-9])/g;
const SSN = /(?<![\d-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\d-])/;
const ACCOUNT_NO = /\b(?:account|acct)[ ._-]?(?:number|no\.?|#|num)[ \t]*[:=#-]?[ \t]*\d[\d -]{4,28}\d/i;

/** Does this text hold card, IBAN, US SSN or "account number" values? Only for counting: these are imported. */
export function accountLike(text: string): boolean {
  const t = normalise(text);
  return cardsIn(t) || ACCOUNT_NO.test(t) || SSN.test(t) || [...t.matchAll(IBAN)].some((m) => ibanOk(m[0]));
}

const CARD_KEYWORD = /(?<![a-z])(?:cvv2?|cvc2?|pin|password|passcode|security[ _-]?code)(?![a-z])/i;

// ------------------------------------------------------------------ the scan
function windows(line: string): string[] {
  if (line.length <= WINDOW) return [line];
  const out: string[] = [];
  for (let i = 0; i < line.length; i += STEP) { out.push(line.slice(i, i + WINDOW)); if (i + WINDOW >= line.length) break; }
  return out;
}

function scanVariant(t: string, hit: Set<SecretReason>, entropy: { shape: 'url' | 'other' | null }): void {
  if (PRIVATE_KEY.test(t)) hit.add('private_key');
  const lines = t.split(LINE_BREAK);
  const joined = lines.length > 1 ? lines.map((l) => l.trim()).join('') : t; // a token broken over lines
  let rest = t;
  for (const re of TOKENS) {
    const g = new RegExp(re.source, 'g');
    if (g.test(t) || g.test(joined)) hit.add('token_prefix');
    rest = rest.replace(g, ' ');
  }
  for (const m of t.matchAll(CONN)) if (connPasswordIsReal(m[2])) hit.add('connection_string');
  rest = rest.replace(CONN, ' ');
  if (!hit.has('credential_line') && multiLine(lines)) hit.add('credential_line');
  for (const line of lines) {
    if (hit.has('credential_line') && hit.has('card_number')) break;
    for (const w of windows(line)) {
      if (!hit.has('credential_line')) {
        if (credentialInLine(w, w.toLowerCase())) hit.add('credential_line');
      }
      if (!hit.has('card_number') && CARD_KEYWORD.test(w) && cardsIn(w)) hit.add('card_number'); // a card with its CVV or PIN
    }
  }
  const shape = highEntropyShape(rest);
  if (shape) { hit.add('high_entropy'); entropy.shape ??= shape; }
}

/** Like detectSecrets, and which shape the high-entropy hit had: in a URL field, or a random-looking token elsewhere. */
export function detectSecretsDetailed(text: string): { reasons: SecretReason[]; entropy: 'url' | 'other' | null } {
  const base = normalise(text);
  const hit = new Set<SecretReason>();
  const entropy: { shape: 'url' | 'other' | null } = { shape: null };
  scanVariant(base, hit, entropy);
  if (CONFUSABLE_RE.test(base)) scanVariant(fold(base), hit, entropy);
  return { reasons: ORDER.filter((r) => hit.has(r)), entropy: entropy.shape };
}

/** Reasons this text looks like it holds a secret, each at most once, in a fixed order. Empty = nothing found. */
export function detectSecrets(text: string): SecretReason[] {
  return detectSecretsDetailed(text).reasons;
}

/**
 * File names (or, with isDir, folder names) that say "this holds credentials". Errs on refusing. A file called "api tokens",
 * "my pins" or "secrets" is refused; "Secret santa" and "The Secret History" are not; a folder called "login" is fine.
 */
export function secretFileName(name: string, isDir = false): boolean {
  const n = fold(normalise(name)).toLowerCase();
  const stem = n.replace(/\.md$/, '');
  const word = "[a-z0-9'\u2019]+";
  const number = '(?:[ _-]+\\d[\\d-]*)?'; // "My secrets 2024"
  return n.startsWith('.env')
    || /(password|passwd|passwort|passphrase|credential|api[ _-]?key|apikey|private[ _-]?key|seed[ _-]?(?:phrase|words?)|recovery[ _-]?(codes?|keys?)|backup[ _-]?codes?|2fa|mfa[ _-]?codes?|bitwarden|1password|keepass|lastpass|id_rsa|id_ed25519)/.test(n)
    || new RegExp(`^(?:${word}[ _-]){0,2}(?:${isDir ? 'secrets|logins|tokens|creds|pw' : 'secrets?|tokens?|logins?|creds?|keys?|pins?|pw'})${number}$`).test(stem)
    || /\.(pem|key|p12|pfx)$/.test(n);
}
