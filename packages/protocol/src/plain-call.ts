// A permission card in plain words, made from the real call and never from what the agent says about it. The agent is taken to be
// hostile: a sentence is written only when the call reads one way and every part of it is known, whole and ordinary text. The face of a
// card never shows code, a command, a raw field or a path (owner, 2026-12-24); those are in Details. So a call these words can't say, and
// that the explanation alone would have to vouch for, says that Talos can't check it. Nothing here changes what is signed. Pure.
import {
  AGENT_FILE_FIND,
  BLIND_FIND,
  type CardT,
  type CommitAuthorT,
  commandOf,
  commandParts,
  connectorAction,
  connectorName,
  controlFileFinds,
  DATA_FIND,
  deletesData,
  describeCommand,
  EXPLAIN_TAGS,
  type ExplainShown,
  type ExplainTag,
  explainShown,
  findSentence,
  hasDuplicateJsonKey,
  isBuiltIn,
  isConnector,
  kindTitle,
  mentionsSending,
  ONLY_READS,
  ordinaryCommand,
  ordinaryFile,
  ordinaryText,
  PERMISSION_DEFAULT_NO_TEXT,
  PERMISSION_DEFAULT_NO_WARNING,
  PERMISSION_OLD_CLIENT_WARNING,
  PROJECT_CODE_FIND,
  pathWords,
  permissionCardAllowsPrimary,
  permissionHiddenReasons,
  permissionRequestOf,
  permissionVisibleText,
  placesOnce,
  plainPlace,
  plainSearch,
  programFile,
  QUIET_FINDS,
  QUOTES,
  RUNS_FIND,
  readCommand,
  runnableFile,
  SECRET_LIKE,
  sendsMail,
  toolOf,
  wideFolder,
} from './index.ts'
import { isPlainLookup, lookupWords, SIGN_IN_CODES } from './lookup-words.ts'
import { saysItself } from './talos-tool-words.ts'

type Input = Record<string, unknown>

const FILE_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
/** Tools whose names in the call the Mac follows through links (apps/bridge/src/permission/seen.ts). */
const LOOKED_AT: ReadonlySet<string> = new Set([...FILE_TOOLS, 'Bash', 'Read', 'Grep', 'Glob'])
const DELETE_WORDS = /delete|remove|destroy|erase|trash|purge|wipe/i

const own = (table: Readonly<Record<string, string>>, key: string): string | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined

/** The call's input when it reads one way only: a plain object with no doubled key. */
export function callInput(text: string): Input | null {
  try {
    const v: unknown = JSON.parse(text)
    if (!v || typeof v !== 'object' || Array.isArray(v) || hasDuplicateJsonKey(text)) return null
    return v as Input
  } catch {
    return null
  }
}

const only = (input: Input, keys: readonly string[]): boolean => Object.keys(input).every((k) => keys.includes(k))
const sentence = (before: string, words: string | null, after = '.'): string | null =>
  words === null ? null : `${before}${words}${after}`

function editWords(i: Input, home: string | undefined): string | null {
  if (!only(i, ['file_path', 'old_string', 'new_string', 'replace_all'])) return null
  if (typeof i.old_string !== 'string' || typeof i.new_string !== 'string') return null
  if (i.replace_all !== undefined && typeof i.replace_all !== 'boolean') return null
  const verb =
    i.old_string === '' ? 'Puts new text into ' : i.new_string === '' ? 'Removes text from ' : 'Changes part of '
  return sentence(verb, pathWords(i.file_path, home))
}

function notebookWords(i: Input, home: string | undefined): string | null {
  if (!only(i, ['notebook_path', 'new_source', 'cell_id', 'cell_type', 'edit_mode'])) return null
  const verb = i.edit_mode === 'delete' ? 'Deletes part of ' : 'Changes part of '
  return sentence(verb, pathWords(i.notebook_path, home))
}

function searchWords(i: Input, tool: string, home: string | undefined): string | null {
  const keys = ['pattern', 'path', 'glob', 'type', 'output_mode', 'head_limit', 'offset', 'multiline', 'context']
  if (!only(i, tool === 'Glob' ? ['pattern', 'path'] : [...keys, '-i', '-n', '-o', '-A', '-B', '-C'])) return null
  if (typeof i.pattern !== 'string') return null
  // a file pattern can name another folder than `path` does
  const files = tool === 'Glob' ? i.pattern : (i.glob ?? '')
  if (typeof files !== 'string' || /^[/~]|\.\.|[{,]\s*[/~]/.test(files)) return null
  // no plain words make a search through the whole home folder small
  if (wideFolder(i.path, home)) return null
  const last = typeof i.path === 'string' ? (i.path.split('/').at(-1) ?? '') : ''
  const where =
    i.path === undefined
      ? 'the folder your agent works in'
      : pathWords(i.path, home, /.\.\w+$/.test(last) ? 'file' : 'folder')
  if (tool === 'Glob') return sentence('Looks for files in ', where)
  // a pattern, or many lines around each find, can show whole files
  const around = [i['-A'], i['-B'], i['-C'], i.context]
  if (around.some((n) => n !== undefined && !(Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 5)))
    return null
  return ordinaryText(i.pattern, 60) && plainSearch(i.pattern)
    ? sentence(`Looks for the text \u201c${i.pattern}\u201d in `, where)
    : null
}

/** The words an address is made of: "news, visiting arrangements". Null when it holds more than words and short names. */
function addressWords(path: string): string | null {
  const words = path
    .split('/')
    .filter(Boolean)
    .map((p) => p.replace(/\.html?$/i, '').replace(/[-_]+/g, ' '))
  // letters mixed with digits are no words, and a part that is left out would be a part that is not said
  if (words.some((p) => /^(?=\S*\d)[a-z0-9]+$/i.test(p) && !/^\d{1,4}$/.test(p))) return null
  const text = words.join(', ')
  return text === '' || (ordinaryText(text, 120) && /^[\p{L}\p{N} ,.()]+$/u.test(text)) ? text : null
}

/**
 * The site of one web address, read as the browser reads it, or null when a person could read another one there: a sign-in or any other
 * `@`, a backslash, a mark that can't be seen, letters of another alphabet, or a site that is not written out in the address itself.
 */
export function siteOf(address: string): string | null {
  if (/[\\@\s\p{C}]/u.test(address) || !URL.canParse(address)) return null
  const { protocol, hostname } = new URL(address)
  const written = /^https?:\/\/([a-z0-9.-]+)(?::\d+)?(?=[/?#]|$)/i.exec(address)?.[1]?.toLowerCase()
  if (!/^https?:$/.test(protocol) || !hostname || written !== hostname || hostname.length > 60) return null
  // a long part with digits may be a key
  return /(?:^|\.)xn--|\.$/.test(hostname) || /(?=[\w-]*\d)[\w-]{32,}/.test(hostname) ? null : hostname
}

function pageWords(i: Input): string | null {
  if (!only(i, ['url', 'prompt']) || typeof i.prompt !== 'string' || !ordinaryText(i.url, 200)) return null
  // an address with a query or a fragment can carry more than a page's name
  const path = /^https?:\/\/[^/?#]+(\/[^?#%]*)?$/i.exec(i.url)
  const site = siteOf(i.url)
  const page = addressWords(path?.[1] ?? '')
  if (!path || site === null || page === null) return null
  return page === ''
    ? `Your agent opens the first page of ${site}.`
    : `Your agent opens a page on ${site}: \u201c${page}\u201d.`
}

const ADDRESS = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i
/** The addresses of one field, [] when it is not there, or null when one of them is not a plain address. */
function addresses(v: unknown): string[] | null {
  if (v === undefined || v === null || v === '') return []
  const list = typeof v === 'string' ? v.split(/[,;]/) : v
  if (!Array.isArray(list)) return null
  const out: string[] = []
  for (const a of list) {
    const one = typeof a === 'string' ? a.trim() : ''
    if (!ADDRESS.test(one) || /[@.]xn--/i.test(one) || one.length > 80) return null
    out.push(one)
  }
  return out
}

function mailWords(i: Input, tool: string): string | null {
  if (!only(i, ['to', 'cc', 'bcc', 'subject', 'body']) || typeof i.body !== 'string') return null
  const [to, cc, bcc] = [addresses(i.to), addresses(i.cc), addresses(i.bcc)]
  if (!to?.length || !cc || !bcc || to.length + cc.length + bcc.length > 6 || !ordinaryText(i.subject, 100)) return null
  const connector = connectorName(tool)
  if (!connector) return null
  return [
    `With the connector \u201c${connector}\u201d, to ${to.join(', ')}`,
    cc.length > 0 ? `, with a copy to ${cc.join(', ')}` : '',
    bcc.length > 0 ? `, with a hidden copy to ${bcc.join(', ')}` : '',
    `. Subject: \u201c${i.subject}\u201d.`,
  ].join('')
}

/** A change to source or data says what kind of file it is; a settings, start or build file has a warning instead (plainWarnings). */
const partOfProgram = (i: Input, home: string | undefined, said: string | null): string | null =>
  said !== null &&
  typeof i.file_path === 'string' &&
  !ordinaryFile(i.file_path) &&
  programFile(i.file_path, home) === 'source'
    ? `${said} This is part of a program.`
    : said

const PACKAGE_FILE = /(?:^|\/)package\.json$/i
/** Scripts that an install runs by itself. */
const RUNS_UNASKED = /"(?:(?:pre|post)\w+|prepare|install)\\?"\s*:/
/** The project's own `package.json` in the owner's home, where nothing in the change names a script that runs unasked. */
function packageFile(card: CardT): boolean {
  if (!/^(?:Write|Edit)$/.test(toolOf(card) ?? '')) return false
  const text = permissionRequestOf(card)?.input_preview ?? ''
  const path = callInput(text)?.file_path
  const home = card.seen?.home
  if (typeof path !== 'string' || !home || !path.startsWith(`${home}/`) || !PACKAGE_FILE.test(path)) return false
  if (/\/(?:node_modules|\.\.?)\//.test(path) || !plainPlace(path) || controlFileFinds(path, 'writes').length > 0)
    return false
  return ![callInput(text)?.content, callInput(text)?.new_string].some(
    (t) => typeof t === 'string' && RUNS_UNASKED.test(t),
  )
}

/** What the call does, in Talos's own words, or null when they can't say it for certain. */
export function plainSentence(card: CardT): string | null {
  const said = stepsSaid(card)
  if (said === null) return null
  if (packageFile(card)) return `${said} It lists what the project installs and runs.`
  return toolOf(card) === 'Bash' ? placesOnce(said, card.seen?.works_in) : said
}

/** The same step by step, each with its whole place: the title and the warnings read it. */
function stepsSaid(card: CardT): string | null {
  const r = permissionRequestOf(card)
  if (!r || !permissionCardAllowsPrimary(card) || permissionHiddenReasons(r).length > 0) return null
  if (card.warning === PERMISSION_OLD_CLIENT_WARNING) return null // a part may be missing without a mark
  const finds = card.seen?.finds ?? []
  // the name in the call is not the file that is reached
  if (finds.some((f) => AWAY.test(f))) return null
  const home = card.seen?.home
  if (r.tool_name === 'Bash') {
    const command = commandOf(card)
    const said =
      command !== null &&
      describeCommand(command, home, finds.includes(PROJECT_FIND), card.seen?.git_looks, card.seen?.plain_names)
    // where the Mac saw anything at all, "only" is too much
    return said && (!said.startsWith(ONLY_READS) || finds.length === 0) ? said : null
  }
  const input = callInput(r.input_preview)
  if (!input) return null
  switch (r.tool_name) {
    case 'Edit':
      return partOfProgram(input, home, editWords(input, home))
    case 'MultiEdit':
      return only(input, ['file_path', 'edits'])
        ? partOfProgram(input, home, sentence('Changes parts of ', pathWords(input.file_path, home)))
        : null
    case 'NotebookEdit':
      return notebookWords(input, home)
    case 'Write':
      if (!only(input, ['file_path', 'content']) || typeof input.content !== 'string') return null
      return partOfProgram(
        input,
        home,
        // the Mac has looked: a file is there. Else something may have come there by the time the person answers
        card.seen?.file_there
          ? sentence('Replaces ', pathWords(input.file_path, home))
          : sentence('Creates ', pathWords(input.file_path, home), '. If that file is already there, it is replaced.'),
      )
    case 'Read':
      return only(input, ['file_path', 'offset', 'limit', 'pages'])
        ? sentence('Reads ', pathWords(input.file_path, home))
        : null
    case 'Grep':
    case 'Glob':
      return searchWords(input, r.tool_name, home)
    case 'WebFetch':
      return pageWords(input)
    case 'WebSearch':
      return only(input, ['query']) && ordinaryText(input.query, 120)
        ? `Searches for \u201c${input.query}\u201d.`
        : null
    default:
      if (isPlainLookup(r.tool_name)) return lookupWords(r.tool_name, connectorName(r.tool_name) ?? '', input)
      return sendsMail(r.tool_name) && !DELETE_WORDS.test(r.tool_name) ? mailWords(input, r.tool_name) : null
  }
}
/** What the Mac says of a name that a link takes elsewhere. */
const AWAY = /shortcut|through a link/i

// ---- a connector's fields -----------------------------------------------------------------------------------------------------------

/** The fields that mean something to a person, by the names connectors give them. */
const PEOPLE_FIELDS: ReadonlyArray<[RegExp, string]> = [
  [/^(to|recipients?|recipient_?emails?|emails?|attendees|invitees)$/i, 'To'],
  [/^cc$/i, 'Copy to'],
  [/^bcc$/i, 'Hidden copy to'],
  [/^(subject|title|name|summary)$/i, 'Title'],
  [/^(amount|price|total)$/i, 'Amount'],
  [/^currency$/i, 'Currency'],
  [/^(body|text|message|content|description|note|comment)$/i, 'Message'],
  [/^(query|q|search)$/i, 'Looks for'],
]
/** What may stand beside them in a call that only looks something up: dates, counts and which one is meant. */
const LOOKUP_FIELD =
  /^(?:(?:time|date)_?(?:min|max|from|to)|start|end|date|limit|offset|page|page_?(?:size|token)|max_?results|per_?page|time_?zone|id)$/i
const NAMED_ID = /(?:_id|Id)$/
/** An id or a setting of a look-up, by its look: no words, so nothing a person would have to know. */
const ID_LIKE = /^(?=.*\d)[\w@.+=:/-]{1,80}$|^primary$/
const SETTING_LIKE = /^(?=.*\d)[\w:+.-]{1,40}$|^[A-Z]\w+\/[A-Z]\w+$/
const LOOKS_UP = /^(?:list|get|search|find|read|fetch|view|show|look up)\b/
/** The words an action's name may be made of when it only looks something up: one other word, and it may do more (`find_and_pay`). */
const HARMLESS =
  /^(?:list|get|search|find|read|fetch|view|show|look|up|all|my|recent|for|of|in|the|by|a|an|details?|info|metadata|contents?|events?|calendars?|threads?|messages?|mails?|emails?|files?|folders?|documents?|docs?|pages?|notes?|contacts?|channels?|users?|people|labels?|drafts?|tasks?|items?|issues?|projects?|comments?|times?|dates?|id|name|status|profile|availability)$/

/** Text that is code or a database statement: a person can't read it, so it stands in Details only. */
const READS_AS_CODE =
  /[{}<>;=`$|\\]|\w\(|\b(?:select|insert|update|delete|drop|alter|create|truncate|merge|grant)\b.*\b(?:from|into|table|set|where|database|schema|index|view|role|user|on|to|using|cascade)\b|\b(?:drop|truncate)\b/is
const TECHNICAL = /\b(?:sql|json|api|rpc|exec|execute|http|graphql|query|eval|shell|cmd)\b/i

/** What a connector calls the thing it is asked for, in words a person knows; null for a name out of a programmer's book. */
export function plainAction(card: CardT): string | null {
  const action = connectorAction(toolOf(card) ?? '')
  return action !== null && !TECHNICAL.test(action) ? action : null
}

/** Whether a field beside a look-up is what its name says: an id that looks like one, a date, a count, a switch. */
const lookupValue = (key: string, v: unknown): boolean =>
  key !== 'id' && LOOKUP_FIELD.test(key) && (typeof v === 'number' || typeof v === 'boolean')
    ? true
    : typeof v === 'number'
      ? NAMED_ID.test(key) || key === 'id'
      : typeof v === 'string' &&
        (NAMED_ID.test(key) || /^(?:id|page_?token)$/i.test(key)
          ? ID_LIKE.test(v)
          : LOOKUP_FIELD.test(key) && SETTING_LIKE.test(v))

export type PersonField = { label: string; text: string }
/** The fields of a connector's call in words, whether they and the action's name say it all, and whether a field was left out. */
export function connectorFields(card: CardT): { fields: PersonField[]; whole: boolean; left: boolean } {
  const tool = toolOf(card) ?? ''
  const input = callInput(permissionRequestOf(card)?.input_preview ?? '')
  if (isBuiltIn(tool) || !input) return { fields: [], whole: false, left: false }
  const fields: PersonField[] = []
  let left = false
  const does = connectorAction(tool) ?? ''
  let whole = LOOKS_UP.test(does) && does.split(' ').every((w) => HARMLESS.test(w))
  for (const [key, v] of Object.entries(input)) {
    const label = PEOPLE_FIELDS.find(([name]) => name.test(key))?.[1]
    const text =
      Array.isArray(v) && v.every((x) => typeof x === 'string') ? v.join(', ') : typeof v === 'number' ? String(v) : v
    if (label && typeof text === 'string' && text.trim() !== '' && !READS_AS_CODE.test(text.slice(0, 20_000)))
      fields.push({ label, text: text.replace(/\s+/g, ' ').trim() })
    else if (!lookupValue(key, v)) left = true
  }
  if (left) whole = false
  // a call that carries a text or an address somewhere is no look-up, whatever it calls itself
  if (fields.some((f) => f.label !== 'Looks for' && f.label !== 'Title')) whole = false
  return { fields, whole, left }
}

// ---- the title ----------------------------------------------------------------------------------------------------------------------

const LOOK_TITLE = 'Look at files?'
/** Titles for a command that Talos says in one kind of sentence, by how that sentence starts. */
const ACTION_TITLES: ReadonlyArray<[RegExp, string]> = [
  [/^moves .* to the trash$/i, 'Move something to the Trash?'],
  [/^moves /i, 'Move something?'],
  [/^copies /i, 'Copy something?'],
  [/^packs /i, 'Pack files into one?'],
  [/^makes the folder /i, 'Make a folder?'],
  [/^makes an empty file/i, 'Make an empty file?'],
  [/^reads /i, 'Read a file?'],
  [/^only reads files$/i, LOOK_TITLE],
  [/^looks for /i, 'Search your files?'],
  [/^runs the program /i, 'Run a program?'],
  [/^runs the project's own /i, 'Run a tool of the project?'],
  [/^(?:saves changes|marks) /i, 'Save changes in the project?'],
  [/^lists what is in /i, 'Look into a folder?'],
  [/^shows (?:which files|what changed) /i, 'See what changed in the project?'],
  [/^shows the project's history/i, "See the project's history?"],
  [/^switches /i, 'Switch to another version of the project?'],
  [/^lists the project's versions/i, "See the project's versions?"],
  [/^looks up the name and address /i, "See the project's name and address?"],
  [/^opens /i, 'Open a file?'],
  [/^gets the newest /i, 'Get the newest version of the project?'],
]
const DELETING = /delet|eras|remov|empt|throw|trash/i
/** On a doubted card an everyday finding is a warning line too. This one says no more than these titles do. */
const CHANGES_FILES = findSentence('changes files')
const CHANGING: ReadonlySet<string> = new Set([
  'Copy a file?',
  'Copy something?',
  'Move something?',
  'Pack files into one?',
  'Make a folder?',
  'Make an empty file?',
])

/** The words of the command's one step, a `cd` aside; null when there are more. A sentence need not name every step. */
function onlyStep(card: CardT): readonly string[] | null {
  const steps = commandParts(commandOf(card) ?? '')?.filter((p) => p.words[0] !== 'cd')
  return steps?.length === 1 ? (steps[0]?.words ?? null) : null
}

/** What a command deletes, as far as its own words tell: a folder, a file, or no more than "something". */
function deleteTitle(card: CardT, said: string): string {
  const what = /(?:^|, then )deletes (.*?)(?:, then |\.$)/i.exec(said)?.[1]
  if (what === undefined) return 'Delete something?'
  if (/ and (?:\u201c|your |the )/.test(what)) return 'Delete several things?'
  if (/^(?:your|the) /.test(what)) return 'Delete a folder?'
  // read as the shell reads it: a quoted 'rm' or '-rf' is the same word
  const folders = commandParts(commandOf(card) ?? '')?.some(
    ({ words: [name, ...rest] }) => name === 'rmdir' || (name === 'rm' && rest.some((a) => /^-\w*r/i.test(a))),
  )
  if (!folders) return 'Delete a file?'
  return /\.\w+\u201d/.test(what) ? 'Delete something?' : 'Delete a folder?'
}

/**
 * The title of a card. It names the action where Talos knows it, and is made from the very warnings that stand under it, so it never
 * sounds calmer than they do: the worst one gives the title, and any other one leaves only the general title.
 */
export function plainTitle(card: CardT): string {
  const general = kindTitle(card)
  const tool = toolOf(card)
  if (tool === null) return general
  // a card that was answered keeps the title it had
  const open = { ...card, state: 'pending' as const }
  const warned = plainWarnings(open, explainShown(card.explain, card.created_at, Date.parse(card.created_at)))
  const has = (id: string) => warned.some((w) => w.id === id)
  // "Run a program?" is what the warning about programs says; it takes no other title away
  const more = warned.filter((w) => w.id !== 'program' && w.text !== PROJECT_CODE_FIND)
  const text = more.map((w) => w.text).join(' ')
  const connector = connectorName(tool)
  if (connector) {
    if (has('deletes')) return `Delete something in \u201c${connector}\u201d?`
    return warned.some((w) => w.text === findSentence(DATA_FIND))
      ? `Change or delete data in \u201c${connector}\u201d?`
      : general
  }
  if (tool === 'WebFetch' && has('sends')) return 'Send something out?'
  if (tool !== 'Bash') return isBuiltIn(tool) || !has('deletes') ? general : 'Delete something?'
  const said = stepsSaid(open) ?? ''
  if (/erases a disk/i.test(text)) return 'Erase a disk?'
  if (has('deletes') || DELETING.test(text) || /(?:^|, then )deletes /i.test(said)) return deleteTitle(card, said)
  if (has('installs') || /install|downloads a (?:tool|program)/i.test(text)) return 'Install a program?'
  if (/(?:^|, then )installs /i.test(said)) return 'Install a program?'
  if (has('sends') || /\bsends\b/i.test(text) || /(?:^|, then )sends /i.test(said)) return 'Send something out?'
  if (said === '') return general
  const all = said.replace(/\.$/, '').split(', then ')
  // what only looks gives way to a step that does something; the sentence names both
  const acts = all.filter((part) => !LOOK_ONLY.test(part) && !/^reads /i.test(part))
  const titles = (acts.length > 0 ? acts : all).map(
    (part) => ACTION_TITLES.find(([start]) => start.test(part))?.[1] ?? general,
  )
  if (acts.length === 0 && titles.some((t) => t !== titles[0])) titles.fill(LOOK_TITLE)
  const step = onlyStep(card)
  // one `cp` of a name with an ending, without the options that take a folder along
  if (
    step?.[0] === 'cp' &&
    !step.some((w) => /^-\w*[rRa]/.test(w)) &&
    /^copies \u201c[^\u201d]*\.\w+\u201d/i.test(said)
  )
    titles[0] = 'Copy a file?'
  const changing = step !== null && titles.every((t) => CHANGING.has(t))
  if (more.some((w) => !(changing && w.text === CHANGES_FILES))) return general
  if (titles.every((t) => t === titles[0])) return titles[0] as string
  // past the line above, only a warning about a program is left to choose this title
  return warned.length > more.length ? 'Run a program?' : general
}

// ---- how sure the card is -------------------------------------------------------------------------------------------------------------

export type Knows =
  /** Talos's own words cover the call. */
  | 'said'
  /** A call that only shows or looks something up: the explanation may say it. */
  | 'explained'
  /** Neither: the card says that Talos can't tell, and Deny is the main button. */
  | 'nothing'
/**
 * Whether words can stand for the call without its code beside them. `sentence`: Talos's own (plainSentence). Everything unknown,
 * unread, hidden, reached through a link or coming from a Mac that did not look is 'nothing'.
 */
export function knows(card: CardT, own: string | null): Knows {
  const tool = toolOf(card) ?? ''
  const r = permissionRequestOf(card)
  if (!r || permissionHiddenReasons(r).length > 0 || (LOOKED_AT.has(tool) && !card.seen)) return 'nothing'
  // "Talos can't see everything this does" takes any sentence away
  if (card.seen?.finds.some((f) => findSentence(f) === BLIND_FIND)) return 'nothing'
  if (own !== null) return 'said'
  if (tool === 'Bash') {
    const command = commandOf(card)
    return command !== null && ordinaryCommand(command) && card.seen?.finds.every((f) => QUIET_FINDS.has(f))
      ? 'explained'
      : 'nothing'
  }
  return isConnector(tool) && connectorFields(card).whole ? 'explained' : 'nothing'
}

/** Whether Talos's own words say all that the call does, and it has nothing to warn of. Never for a command: the agent can describe that, and one it leaves undescribed must not count for less. */
export function saidWhole(card: CardT): boolean {
  return (
    toolOf(card) !== 'Bash' &&
    knows(card, plainSentence(card)) === 'said' &&
    plainWarnings(card, { kind: 'none' }).length === 0
  )
}

/**
 * The explanation with a path as the name at its end and a web address as its site: the card shows neither whole. Where the site can't be
 * told, and for everything with an `@` in it, which may be a password as well as a mail address, it says no more than "an address".
 */
export const withoutPaths = (text: string): string =>
  text
    .replace(/\S+@\S*?(?=[.,;:!?)"'\u201d]*(?:\s|$))/g, 'an address')
    .replace(
      /\b[a-z][a-z0-9+.-]*:[\\/]+[^\s"'\u201c\u201d]*?(?=[.,;:!?)]*(?:[\s"'\u201c\u201d]|$))/gi,
      (a) => siteOf(a) ?? 'an address',
    )
    .replace(/(?:~|\.{1,2})?(?:\/[\w@%+~.-]*[\w@%+~-])+\/?/g, (p, at: number, all: string) =>
      /[\p{L}\p{N}]/u.test(all[at - 1] ?? '') ? p : `\u201c${p.split('/').filter(Boolean).at(-1) ?? p}\u201d`,
    )

// `rm` as the first word: the end, a space or a shell mark follows (or, in a call that does not parse, a quote or a cut)
const RM = /^\s*rm(?=$|[\s;&|<>()$])/
const RM_IN_TEXT = /"command"\s*:\s*"(?:\s|\\[nrt])*rm(?=$|[\s;&|<>()$"\\\u2026\u22ef])/

/**
 * True when the call is a command that starts with `rm`. Read from the call, never from the agent's words. A call that is cut,
 * not bound to the card or has a doubled key is searched as text, so the line errs on the side of showing.
 */
function startsWithRm(card: CardT): boolean {
  if (toolOf(card) !== 'Bash') return false
  const text = permissionRequestOf(card)?.input_preview ?? card.body ?? ''
  const command = callInput(text)?.command
  if (typeof command === 'string' && commandParts(command)?.[0]?.words[0] === 'rm') return true
  return typeof command === 'string' ? RM.test(command) : RM.test(text) || RM_IN_TEXT.test(text)
}

/** How the bridge starts the description of a call that changes the agent's own files (apps/bridge/src/permission/relay.ts). */
const BRIDGE_CAREFUL = /^(The extra lock is on, so this can only be allowed once\. )?Careful: /

/** The start-up, sign-in and agent files the call names, read here too: an older bridge sends no findings. */
function controlFiles(card: CardT): string[] {
  const tool = toolOf(card) ?? ''
  const r = permissionRequestOf(card)
  const out = BRIDGE_CAREFUL.test(r?.description ?? '') ? [AGENT_FILE_FIND] : []
  if (tool !== 'Bash' && !FILE_TOOLS.has(tool)) return out
  const text = r?.input_preview ?? card.body ?? ''
  const input = callInput(text)
  if (tool === 'Bash') {
    // a command that names such a file may only read it; one that Talos recognises does
    const command = typeof input?.command === 'string' ? input.command : text
    return ordinaryCommand(command) ? out : [...out, ...controlFileFinds(command, 'names')]
  }
  // a call that is cut or doubled does not parse: every path it names counts
  const path = input?.file_path ?? input?.notebook_path
  const paths = typeof path === 'string' ? [path] : [...text.matchAll(PATHS)].map((m) => m[1] as string)
  const content = [input?.content, input?.new_string].find((x) => typeof x === 'string') as string | undefined
  for (const p of paths) out.push(...controlFileFinds(p, 'writes'), ...(runnableFile(p, content) ? [RUNS_FIND] : []))
  return out
}

const PATHS = /"(?:file|notebook)_path"\s*:\s*"((?:[^"\\]|\\.)*)/g

const KEY_LIKE = /(^|[^a-z])(sk|pk|gh[pousr]|xox[a-z])[-_]|(key|token|secret|passw(or)?d|pwd|auth|sig(nature)?)=/i

/** Whether a web address carries something out: a long query, or a part of it that reads like a key and not like words. */
function carriesData(url: string): boolean {
  const rest = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const path = rest.replace(/^[^/?#]*/, '')
  if ((/[?#](.*)$/s.exec(path)?.[1]?.length ?? 0) > 40 || KEY_LIKE.test(path)) return true
  // an article's address is words with hyphens, or a short id
  return rest
    .split(/[/?#&=._,;:~-]+/)
    .some((p) => /^\d{16,}$/.test(p) || p.length > 40 || (p.length >= 16 && /\d/.test(p) && /[a-z]/i.test(p)))
}

const OWN_TAG: Readonly<Record<string, ExplainTag>> = {
  Read: 'Reads files',
  Grep: 'Reads files',
  Glob: 'Reads files',
  WebFetch: 'Sends over the internet',
  WebSearch: 'Sends over the internet',
}
const WORTH_SAYING =
  /\b(download|install|execut|launch|delet|upload|send|internet|password|secret|credential|automatic|hidden|instruct|assistant|forward|collect|steal|track|connect|login|cookie)\w*|\b(runs?|starts|copies|AI)\b|\b(by itself|every time)\b|\b(ssh|api|access|private) keys?\b|\b(at|when|after|on) (you )?(start|log ?in|sign ?in)/i

const LOOK_ONLY =
  /^(?:only reads files\.?$|(?:lists (?:what is in|\u201c|the project's versions)|shows (?:which|what|the project's history|how much space|the date|where a program|your user name)|looks for files in|looks up the name and address))/i
/** What the words Talos wrote for a command already say. */
function commandTag(card: CardT): ExplainTag | null {
  const said = toolOf(card) === 'Bash' ? stepsSaid(card) : null
  if (!said) return null
  if (/^deletes|, then deletes/i.test(said)) return 'Deletes'
  if (said.split(', then ').every((part) => LOOK_ONLY.test(part))) return 'Reads files'
  if (/\binstalls\b/i.test(said)) return 'Installs'
  return /on the internet/.test(said) ? 'Sends over the internet' : null
}

/** The explanation beside a sentence in fixed words, when it found more in the call than those words say. */
export function explainedMore(card: CardT, shown: ExplainShown): { text: string; worse: boolean } | null {
  if (shown.kind !== 'ready' || shown.explain.mismatch) return null
  const { tag, sentence: words } = shown.explain
  const tool = toolOf(card) ?? ''
  // the sentence of a package.json says that already
  const listed = tag === 'Installs' && packageFile(card)
  const usual =
    own(OWN_TAG, tool) ??
    commandTag(card) ??
    (sendsMail(tool) || isPlainLookup(tool) ? 'Sends over the internet' : 'Changes files')
  const worse = !listed && EXPLAIN_TAGS.indexOf(tag) > EXPLAIN_TAGS.indexOf(usual as ExplainTag)
  return worse || (FILE_TOOLS.has(tool) && WORTH_SAYING.test(words)) ? { text: words, worse } : null
}

/**
 * That something goes out, and where to when one field says it. Never for a command: what it reaches can be decided by a setting, an option or
 * another part of it, so its addresses stand in Details only.
 */
function sendsWords(card: CardT): string {
  const tool = toolOf(card) ?? ''
  const input = tool === 'Bash' ? null : callInput(permissionRequestOf(card)?.input_preview ?? '')
  const site = typeof input?.url === 'string' ? siteOf(input.url) : null
  if (site === null) return 'Sends something out.'
  if (tool === 'WebFetch') return `Sends something out. Your agent opens ${site}.`
  const { url: _url, ...others } = input as Input
  // any other address in the call may be the one it really goes to
  const alone = isConnector(tool) && !/:\/|\/\/|@|\\|[\w-]\.[\p{L}\d-]|\w:\d|localhost/iu.test(JSON.stringify(others))
  return alone ? `Sends something out, or gets something, by way of ${site}.` : 'Sends something out.'
}

/** Whether the call names something that reads like a password or a key. What a file is changed to is on the card or in Details. */
function touchesSecret(card: CardT): boolean {
  const tool = toolOf(card) ?? ''
  if (FILE_TOOLS.has(tool) || tool === 'ExitPlanMode') return false
  // a note is opened by its name, which may say what is in it
  if (saysItself(card) && tool !== 'mcp__talos-app__memory_note_read') return false
  if (
    isConnector(tool) &&
    /mail/i.test(tool) &&
    !sendsMail(tool) &&
    SIGN_IN_CODES.test(permissionRequestOf(card)?.input_preview.slice(0, 20_000) ?? '')
  )
    return true
  const command = commandOf(card)
  // words Talos wrote itself name no such thing
  if (command !== null && describeCommand(command, card.seen?.home, false, card.seen?.git_looks) !== null) return false
  return SECRET_LIKE.test((command ?? permissionRequestOf(card)?.input_preview ?? card.body ?? '').slice(0, 20_000))
}

/** The text of an email whose sentence is Talos's own, on one line; null for every other card. */
export function mailMessage(card: CardT, said: string): string | null {
  if (said === '' || !sendsMail(toolOf(card) ?? '')) return null
  const body = callInput(permissionRequestOf(card)?.input_preview ?? '')?.body
  return typeof body === 'string' && body.trim() !== '' ? body.replace(/\s+/g, ' ').trim() : null
}

const PROJECT_FIND = 'runs a tool of this project'
export const PROGRAM_TEXT = "Talos can't see what this program does. It can change, delete or send anything."
const SETTINGS_TEXT = 'This file can change how a program on your Mac works.'
const PRIVATE_TEXT = 'This is a hidden or private place. It can hold passwords, sign-ins or messages.'
const LOOKS: ReadonlySet<string> = new Set(['Read', 'Grep', 'Glob'])

/** What a file tool's path would warn of, for a path a command puts a file at. */
function writtenThere(path: string): string[] {
  const found = [...controlFileFinds(path, 'writes'), ...(runnableFile(path) ? [RUNS_FIND] : [])]
  // a name without an ending may be a folder, except for the build files that are named so and what lies outside the home folder
  const known = /\.\w+$|(?:^|\/)(?:\w*makefile|rakefile|gemfile|dockerfile|procfile|podfile|justfile)$/i.test(path)
  const system = path.startsWith('/') && !/^\/(?:Volumes|tmp|private\/tmp)\//.test(path)
  return found.length === 0 && (known || system) && !ordinaryFile(path) ? [SETTINGS_TEXT] : found
}

export type PlainWarning = { id: string; text: string }

/**
 * The warnings on the face of a card, strongest first; Details never holds one that is not here. `card.warning` (what is not
 * shown of the call) and a mismatch stand beside these.
 */
export function plainWarnings(card: CardT, shown: ExplainShown, doubt = false): PlainWarning[] {
  const tool = toolOf(card) ?? ''
  const tag = shown.kind === 'ready' ? shown.explain.tag : null
  // on a card that can't be sure, all that Talos saw is a warning
  const doubted = doubt || (shown.kind === 'ready' && shown.explain.mismatch)
  const out: PlainWarning[] = []
  const add = (id: string, text: string | null | false) => {
    if (text) out.push({ id, text })
  }
  // what Talos saw stands here whatever the explanation says, and before there is one
  const finds = new Set(card.seen?.finds)
  const saw = (f: string) => finds.delete(f)
  const [deletes, installs, reaches, reachesOne] = [
    saw('deletes files'),
    saw('installs software'),
    saw('reaches out over the internet'),
    saw('reaches out to an internet address'),
  ]
  // a tag says no more than its kind: a line of Talos's own for the same thing is truer ("Erases a disk.", "Downloads from the internet.")
  const tagged = (is: ExplainTag, own: RegExp) => tag === is && ![...finds].some((f) => own.test(f))
  const deleting = deletes || tagged('Deletes', /delet|eras|empt|throw|remov|trash/i)
  const pack = packageFile(card) // its sentence says what it is
  const installing = installs || (!pack && tagged('Installs', /download|install/i))
  const sending = reaches || reachesOne || tagged('Sends over the internet', /download|send/i)
  if (startsWithRm(card)) add('deletes', "Deletes files. Can't be undone.")
  else if (isConnector(tool)) add('deletes', (deleting || DELETE_WORDS.test(tool)) && 'Deletes something.')
  else add('deletes', deleting && 'Deletes files.')
  add('email', mentionsSending(tool) && "Once sent, it can't be taken back.")
  add('installs', installing && 'Installs a program.')
  // the titles of the web tools say this much, and their sentence names the site; not when the address can carry something out
  const web = (tool === 'WebFetch' || tool === 'WebSearch') && plainSentence(card) !== null
  const url = tool === 'WebFetch' ? callInput(permissionRequestOf(card)?.input_preview ?? '')?.url : undefined
  const carries = typeof url === 'string' && carriesData(url)
  add('sends', (carries || (sending && !web && !sendsMail(tool))) && sendsWords(card))
  add('secret', touchesSecret(card) && 'This may touch a password or a key.')
  // read here too: an older Mac sends no findings
  if (isConnector(tool) && deletesData(callInput(permissionRequestOf(card)?.input_preview ?? '') ?? card.body))
    finds.add(DATA_FIND)
  for (const f of new Set([...controlFiles(card), ...finds]))
    if ((doubted || !QUIET_FINDS.has(f)) && !(pack && f === RUNS_FIND)) add(`sees-${out.length}`, findSentence(f))
  const path = FILE_TOOLS.has(tool) ? callInput(permissionRequestOf(card)?.input_preview ?? '') : null
  const file = path?.file_path ?? path?.notebook_path
  const known =
    pack || (typeof file === 'string' && (ordinaryFile(file) || programFile(file, card.seen?.home) !== null))
  if (typeof file === 'string' && !known && !out.some((w) => w.id.startsWith('sees-'))) add('settings', SETTINGS_TEXT)
  if (LOOKS.has(tool)) {
    const input = callInput(permissionRequestOf(card)?.input_preview ?? '')
    const at = input?.file_path ?? input?.path
    if (typeof at === 'string' && !plainPlace(at) && !out.some((w) => w.id === 'secret')) add('private', PRIVATE_TEXT)
  }
  const command = tool === 'Bash' ? commandOf(card) : null
  const does = command === null ? null : readCommand(command, card.seen?.home, card.seen?.finds.includes(PROJECT_FIND))
  for (const text of new Set(does?.writes.flatMap(writtenThere)))
    if (!out.some((w) => w.text === text)) add('writes', text)
  const steps = does?.runs === 'project' && !finds.has(PROJECT_CODE_FIND)
  add('program', does?.runs === 'program' ? PROGRAM_TEXT : steps && PROJECT_CODE_FIND)
  add(
    'default-no',
    // a card from an older bridge carries the note but not the field
    (card.default_no === true || card.warning === PERMISSION_DEFAULT_NO_WARNING) && PERMISSION_DEFAULT_NO_TEXT,
  )
  return out
}

/**
 * What the agent says about a command that Talos can't check, always behind whose words they are; null when there is nothing a person
 * could read whole there: no words, or code. Details has all of it.
 */
export function agentSays(card: CardT, who = 'Your agent'): string | null {
  // a wide gap would put the rest on a line of its own, like words of Talos's
  const said = withoutPaths(permissionVisibleText(card.seen?.says ?? ''))
    .replace(/ {2,}/g, ' ')
    .trim()
  if (said === '' || READS_AS_CODE.test(said)) return null
  return `${who} says: \u201c${said.replace(QUOTES, '"')}\u201d`
}

const wordsOf = (text: string): string[] =>
  (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((w) => !/^(?:the|an?|this|it|is|that|your|my)$/.test(w))
    .map((w) => w.replace(/s$/, ''))
/** Whether `text` holds every word of `part` in the same order, and both or neither say a "not": then `part` adds nothing. */
export function saysAlso(text: string, part: string): boolean {
  const no = /\b(?:not?|never|nothing|without|\w+n['\u2019]t)\b/i
  if (no.test(text) !== no.test(part)) return false
  const left = wordsOf(part)
  for (const w of wordsOf(text)) if (w === left[0]) left.shift()
  return left.length === 0
}

/** Whose name and address the project's history keeps for a commit. */
export const authorWords = (author: CommitAuthorT): string =>
  author === 'none'
    ? 'No name and address are set for this project yet.'
    : author === 'unclear'
      ? "Talos can't tell which name and address the project's history will show."
      : `The project's history will show the name \u201c${author.name}\u201d and the address ${author.email}.`

export const PLAN_ACCESS_TEXT =
  'Starting this plan gives Claude the same access it had before planning. That may include full access.'
