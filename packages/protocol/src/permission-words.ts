// A permission call in Talos's own words, for people who are not developers (owner, 2026-12-24: "we don't show code in this app"). Made
// from the call alone, never from what the agent or the explanation says. A name from the call stands in quotes and only when it is short,
// ordinary text; a folder is said by its name, never as a path. Null always means: these words can't say it, so the card says that Talos
// can't tell. When in doubt, null. Pure.
import { hasDuplicateJsonKey } from './json-dup-keys.ts'
import type { CardT } from './models.ts'
import { permissionRequestOf, permissionVisibleText } from './permission.ts'
import {
  asksVersion,
  commandParts,
  gitConfigLook,
  ordinaryFile,
  ordinaryPart,
  plainPlace,
} from './permission-ordinary.ts'
import { controlFileFinds } from './permission-seen.ts'

// ---- names and places -------------------------------------------------------------------------------------------------------------

/** Every double quote mark that could be taken for the end of a quote. */
export const QUOTES = /["\u201c\u201d\u201e\u201f\u00ab\u00bb\u275d\u275e\u301d\u301e\u301f\uff02]/g
const LATIN = /\p{Script=Latin}/u
const LOOKS_LATIN = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}]/u
const RIGHT_TO_LEFT = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}]/u
const UNSEEN = /[\p{C}\p{M}\p{Default_Ignorable_Code_Point}]/u

/**
 * Whether a value from the call may stand inside a sentence of Talos's own: short, with nothing hidden, no quote mark that ends the
 * quote early, no padding, no letters mixed from alphabets that look alike, and no direction that could turn the sentence around.
 */
export function ordinaryText(v: unknown, max: number): v is string {
  if (typeof v !== 'string' || v.trim() === '' || v !== v.trim() || [...v].length > max) return false
  const composed = v.normalize('NFC')
  if (/\s{2}/.test(v) || v.search(QUOTES) >= 0 || UNSEEN.test(composed)) return false
  if (permissionVisibleText(v) !== v || v.normalize('NFKC') !== composed) return false
  return !(LATIN.test(v) && LOOKS_LATIN.test(v)) && !RIGHT_TO_LEFT.test(v)
}

/** A place on the Mac: under the owner's home, under the folder the agent works in, or anywhere else. */
type Place = { base: 'home' | 'agent' | 'root'; parts: string[] }
const HOME_FOLDERS: ReadonlySet<string> = new Set(['Desktop', 'Documents', 'Downloads', 'Movies', 'Music', 'Pictures'])

function partsOf(path: string): string[] | null {
  const parts = path.split('/').filter((p) => p !== '' && p !== '.')
  return parts.every((p) => p !== '..' && ordinaryText(p, 80)) ? parts : null
}

/** `at`: the folder a relative name starts from. `home`: the owner's home as the Mac named it. */
function placeOf(path: string, home: string | undefined, at: Place = { base: 'agent', parts: [] }): Place | null {
  if (path === '' || path.length > 300 || /^\w[\w+.-]*:\/\//.test(path)) return null
  if (path === '~' || path.startsWith('~/')) {
    const parts = partsOf(path.slice(1))
    return parts && { base: 'home', parts }
  }
  if (path.startsWith('~')) return null
  const parts = partsOf(path)
  if (!parts) return null
  if (!path.startsWith('/')) return { base: at.base, parts: [...at.parts, ...parts] }
  const own = home ? partsOf(home) : null
  return own && own.length > 0 && own.every((p, i) => parts[i] === p)
    ? { base: 'home', parts: parts.slice(own.length) }
    : { base: 'root', parts }
}

const AGENT_FOLDER = 'the folder your agent works in'
/** "your Documents folder", "the folder “site” in your home folder", "the folder “etc”, outside your home folder". Never a path. */
function folderWords({ base, parts }: Place): string {
  const last = parts.at(-1)
  if (base === 'agent') return last ? `the folder \u201c${last}\u201d where your agent works` : AGENT_FOLDER
  if (base === 'root')
    return last ? `the folder \u201c${last}\u201d, outside your home folder` : 'the topmost folder of this Mac'
  const [first] = parts
  if (!last || !first) return 'your home folder'
  const known = HOME_FOLDERS.has(first)
  if (known && parts.length === 1) return `your ${first} folder`
  const inside = known ? `your ${first} folder` : 'your home folder'
  // the folders between that place and this one: the first is named, so nobody has to look for it
  const [top, ...more] = parts.slice(known ? 1 : 0, -1)
  return `the folder \u201c${last}\u201d${more.length > 0 ? ', somewhere' : ''}${top ? ` in \u201c${top}\u201d` : ''} in ${inside}`
}
const fileWords = (p: Place): string =>
  p.parts.length === 0 || (p.base === 'home' && p.parts.length === 1 && HOME_FOLDERS.has(p.parts[0] as string))
    ? folderWords(p)
    : `\u201c${p.parts.at(-1)}\u201d in ${folderWords({ ...p, parts: p.parts.slice(0, -1) })}`

/** `“Rota.pdf” in your Downloads folder`, or null for a path that can't be said in words. */
export function pathWords(path: unknown, home: string | undefined, as: 'file' | 'folder' = 'file'): string | null {
  const place = typeof path === 'string' && !/^\s|\s$/.test(path) ? placeOf(path, home) : null
  if (!place || (as === 'file' && place.parts.length === 0)) return null
  return as === 'file' ? fileWords(place) : folderWords(place)
}

// ---- titles -----------------------------------------------------------------------------------------------------------------------

const TITLES: Readonly<Record<string, string>> = {
  Bash: 'Do something on your Mac?',
  Edit: 'Change a file?',
  Write: 'Change a file?',
  MultiEdit: 'Change a file?',
  NotebookEdit: 'Change a file?',
  Read: 'Read a file?',
  Grep: 'Search your files?',
  Glob: 'Search your files?',
  WebFetch: 'Open a web page?',
  WebSearch: 'Search the web?',
  ExitPlanMode: 'Start a plan?',
}
/** Readable forms of what some connectors call themselves. The name is the connector's own claim, so it always stands in quotes. */
const CONNECTORS: Readonly<Record<string, string>> = {
  claude_ai_Gmail: 'Gmail',
  claude_ai_Google_Calendar: 'Google Calendar',
  claude_ai_Google_Drive: 'Google Drive',
  claude_ai_Slack: 'Slack',
  claude_ai_Notion: 'Notion',
}
export const isBuiltIn = (tool: string): boolean => Object.hasOwn(TITLES, tool)
export const isConnector = (tool: string): boolean => tool.startsWith('mcp__')
/** A plain send, reply or forward of a mail, by the whole name of the action: `create_mail_forwarding` is something else. */
export const sendsMail = (tool: string): boolean =>
  mentionsSending(tool) &&
  /^(?:send|reply(?: to)?|forward)(?: (?:an? )?(?:e ?mail|mail|message|thread|draft|reply))?$/.test(
    connectorAction(tool) ?? '',
  )
/** Any action whose name speaks of sending and mail: it gets the warning, not the title. */
export const mentionsSending = (tool: string): boolean =>
  isConnector(tool) && /send|reply|forward/i.test(tool) && /mail/i.test(tool)

/** The call's tool, or the one in the title Talos composed when the call was too long to bind. */
export const toolOf = (card: CardT): string | null =>
  permissionRequestOf(card)?.tool_name ?? /^Allow ([\w.-]+)\?$/.exec(card.title)?.[1] ?? null

const PLAIN_NAME = /^[\w.:-]+$/
const spaced = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\s-]+/g, ' ')
    .trim()

/** What a connector calls itself, for a place in quotes; null for a name that can't be read as one. */
export function connectorName(tool: string): string | null {
  const server = isConnector(tool) && PLAIN_NAME.test(tool) ? (tool.split('__')[1] ?? '') : ''
  const name = Object.hasOwn(CONNECTORS, server)
    ? CONNECTORS[server]
    : server
        .replace(/^claude_ai_/, '')
        .replace(/_+/g, ' ')
        .trim()
  return name && name.length <= 40 ? name : null
}
/** What a connector calls the thing it is asked for: "execute sql". */
export function connectorAction(tool: string): string | null {
  const action = connectorName(tool) ? spaced(tool.split('__').slice(2).join(' ')).toLowerCase() : ''
  return action !== '' && action.length <= 60 ? action : null
}

/** The title by kind of call alone. The app says more where Talos knows the action (plain-call.ts `plainTitle`). */
export function kindTitle(card: CardT): string {
  const tool = toolOf(card)
  if (tool === null) return 'Allow this request?'
  if (tool === 'Write' && card.seen?.new_file) return 'Make a file?'
  if (isBuiltIn(tool)) return TITLES[tool] as string
  if (sendsMail(tool)) return 'Send an email?'
  const connector = connectorName(tool)
  if (connector) return `Use the connector \u201c${connector}\u201d?`
  // a name with look-alike letters or odd characters is not repeated as if it could be read; Details shows it
  return PLAIN_NAME.test(tool) && tool.length <= 40
    ? `Let your agent use \u201c${spaced(tool)}\u201d?`
    : 'Let your agent use a tool with an unusual name?'
}

// ---- commands ---------------------------------------------------------------------------------------------------------------------

/**
 * Whether a search text is only itself: letters, digits and plain marks, and long enough not to stand in nearly every line. A dot stands
 * for any character, and other marks for more, so such a pattern may find everything there is. `exact`: the search reads a dot as a dot.
 */
export const plainSearch = (text: string, exact = false): boolean =>
  /[\p{L}\p{N}]{3}/u.test(text) && (exact ? /^[\p{L}\p{N} .,'_-]+$/u : /^[\p{L}\p{N} ,'_-]+$/u).test(text)

type Args = readonly string[]
const PATTERN = /[*?[\]]/
const PACKAGE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:@[\w.^~-]+)?$/i
const list = (words: string[]): string =>
  words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : (words[0] ?? '')
const quoted = (names: string[]): string => list(names.map((n) => `\u201c${n}\u201d`))

/** The options and names of one program: null when an option is not one of `options` or there are fewer or more names than allowed. */
function split(args: Args, options: RegExp, least: number, most: number): string[] | null {
  const names = args.filter((a) => !a.startsWith('-'))
  if (args.some((a) => a.startsWith('-') && !options.test(a)) || names.length < least || names.length > most)
    return null
  return names
}

/** `writes` takes every path the program may put a file at, so it gets the warnings a file tool's path gets. */
type Say = (args: Args, place: (name: string) => Place | null, writes: (path: string) => void) => string | null
/** Names in words, or null when one of them is a pattern, a secret-looking place or can't be said. */
function places(names: string[] | null, place: (name: string) => Place | null, plain = true): string[] | null {
  const words = names?.map((n) => {
    const p = PATTERN.test(n) || (plain && !plainPlace(n)) ? null : place(n)
    return p && fileWords(p)
  })
  return words && !words.includes(null) ? (words as string[]) : null
}
const say = (before: string, words: string[] | null, after = ''): string | null =>
  words && `${before} ${list(words)}${after}`

/** A place as a path again, for the checks that read paths; one in the owner's home starts with `~`. */
const pathOf = ({ base, parts }: Place): string =>
  (base === 'root' ? ['', ...parts] : base === 'home' ? ['~', ...parts] : parts).join('/')

const moves =
  (verb: string): Say =>
  (args, place, writes) => {
    const names = split(args, /^-[nfRrapv]+$/, 2, 2)
    // `dots/` and `dots/.` mean what is inside, hidden files too, not the folder that is named
    if (names?.[0] && /(?:^|\/)\.?$/.test(names[0])) return null
    const from = places(names?.slice(0, 1) ?? null, place)
    if (names && from && verb === 'moves' && /^~\/\.Trash\/?$/.test(names[1] as string))
      return `moves ${from[0]} to the Trash`
    const to = places(names?.slice(1) ?? null, place)
    if (!from || !to || !names) return null
    const target = place(names[1] as string)
    if (target) {
      const path = pathOf(target)
      writes(path)
      // the target may be a folder: the file then keeps its name in there
      writes(`${path}/${(names[0] as string).split('/').at(-1)}`)
    }
    return `${verb} ${from[0]} to ${to[0]}, replacing what may already be there`
  }
/** A program of the agent's own folder, run with nothing added: what is added could change what it does. */
const runs: Say = ([file = '', ...rest], place) =>
  rest.length > 0 || file.startsWith('-') || /^[~/]/.test(file) ? null : say('runs the program', places([file], place))
const installs =
  (verbs: RegExp, bare?: string): Say =>
  ([verb = '', ...rest]) => {
    if (!verbs.test(verb)) return null
    const names = split(rest, /^(?:-D|--save-dev)$/, 0, 3)
    if (!names?.every((n) => PACKAGE.test(n))) return null
    return names.length > 0 ? `installs ${quoted(names)} from the internet` : (bare ?? null)
  }
const steps: Say = (args, place, writes) => {
  const [verb, name, ...rest] = args
  if (verb === 'test' && args.length === 1) return "runs the project's own checks"
  if (verb === 'run' && name && rest.length === 0 && /^[\w:.-]{1,40}$/.test(name))
    return `runs the project's own step \u201c${name}\u201d`
  return installs(/^(?:install|i|add|ci)$/, 'installs the programs this project needs from the internet')(
    args,
    place,
    writes,
  )
}
const reads: Say = (args, place) => {
  const names = split(
    args.filter((a, i) => !(/^-[nc]$/.test(args[i - 1] ?? '') && /^\+?\d+$/.test(a))),
    /^-[a-zA-Z]{0,4}\d*$/,
    1,
    3,
  )
  // one other file by the rules of the Read tool, in the owner's home or the agent's folder
  const one = names?.length === 1 && place(names[0] as string)
  return names?.every((n) => ordinaryFile(n)) || (one && one.base !== 'root' && one.parts.length > 0)
    ? say('reads', places(names, place))
    : null
}
/** What a checking tool may be given and still run only the project's own code: a file or folder of the project, or a switch with no value. */
const OWN_ARG = (a: string): boolean =>
  /^(?:--(?:noEmit|watch|fix|run|coverage|ci|silent|verbose)|-w)$/.test(a) ||
  (/^\w[\w./-]*$/.test(a) && !a.split('/').includes('..'))
const CHECKERS = /^(?:tsc|vitest|jest|mocha|eslint|biome|playwright|pyright)$/

const GIT: Readonly<Record<string, Say>> = {
  add: (args, place) =>
    args.length === 1 && /^(?:-A|--all|\.)$/.test(args[0] as string)
      ? 'marks every change in the project to be saved in its history'
      : say('marks', places(split(args, /^$/, 1, 3), place), " to be saved in the project's history"),
  commit: (args) =>
    ordinaryPart(['git', 'commit', ...args], false) || (/^-a?m$/.test(args[0] ?? '') && args.length === 2)
      ? "saves changes in the project's history on this Mac"
      : null,
  push: (args) => shared(args, "sends the project's saved changes to"),
  pull: (args) => shared(args, 'gets the newest version of the project from'),
  fetch: (args) => shared(args, 'gets the newest version of the project from'),
}
/** `origin` is the project's usual shared copy; any other name is said, and an address is not a name. */
function shared(args: Args, before: string): string | null {
  const [remote = 'origin', ...branch] = args
  if (args.length > 2 || ![remote, ...branch].every((a) => /^\w[\w./-]{0,60}$/.test(a))) return null
  if (remote !== 'origin' && /[./]/.test(remote)) return null
  return `${before} its shared copy${remote === 'origin' ? '' : ` called \u201c${remote}\u201d`} on the internet`
}

const SAYS: Readonly<Record<string, Say>> = {
  rm: (a, place) => say('deletes', places(split(a, /^-[rfRv]+$/, 1, 3), place)),
  rmdir: (a, place) => say('deletes', places(split(a, /^$/, 1, 3), place)),
  trash: (a, place) => say('moves', places(split(a, /^$/, 1, 3), place), ' to the Trash'),
  mv: moves('moves'),
  cp: moves('copies'),
  mkdir: (a, place) => say('makes the folder', places(split(a, /^-p$/, 1, 3), place)),
  touch: (a, place) => say('makes an empty file, unless it is already there:', places(split(a, /^$/, 1, 3), place)),
  zip: (a, place) => {
    const names = split(a, /^-[rqj9]+$/, 2, 4)
    const [archive, ...packed] = places(names, place) ?? []
    return archive && /\.zip$/i.test(names?.[0] ?? '') ? `packs ${list(packed)} into ${archive}` : null
  },
  cat: reads,
  head: reads,
  tail: reads,
  wc: reads,
  python3: runs,
  python: runs,
  node: runs,
  ruby: runs,
  bash: runs,
  sh: runs,
  zsh: runs,
  npm: steps,
  pnpm: steps,
  yarn: steps,
  bun: (args, place, writes) =>
    // `bun run cleanup.js` runs that file, not a step of the project
    args[0] === 'run' && /[./]/.test(args[1] ?? '') ? runs(args.slice(1), place, writes) : steps(args, place, writes),
  brew: installs(/^install$/),
  pip: installs(/^install$/),
  pip3: installs(/^install$/),
  gem: installs(/^install$/),
  cargo: installs(/^install$/),
  grep: (args, place) => {
    const names = split(args, /^-[rRniIlLcwoEFhH]+$/, 1, 4)
    const [what = '', ...where] = names ?? []
    const exact = args.some((a) => /^-\w*F/.test(a))
    if (!names || !ordinaryText(what, 60) || !plainSearch(what, exact) || !plainPlace(what)) return null
    // through folders only inside the one the agent works in: any other may hold sign-ins, and may hold this project too
    const deep = args.some((a) => /^-\w*[rR]/.test(a))
    if (deep && (where.length > 0 ? where : ['.']).some((n) => place(n)?.base !== 'agent')) return null
    const words = places(where, place)
    return words && `looks for the text \u201c${what}\u201d${words.length > 0 ? ` in ${list(words)}` : ''}`
  },
  git: ([sub = '', ...rest], place, writes) =>
    Object.hasOwn(GIT, sub) ? (GIT[sub]?.(rest, place, writes) ?? null) : null,
}

/** Harmless daily things, alone on their line, in fixed words: so the card stays calm while the explanation is still coming. */
const LOOKS: Readonly<
  Record<string, (args: Args, home: string | undefined, command: string, gitRead: boolean) => string | null>
> = {
  ls: (args, home) => {
    const names = split(args, /^-[aAlhtrS1FGpT]+$/, 0, 3)
    return folders('lists what is in', names?.length === 0 ? ['.'] : names, home)
  },
  // names of files only: every test it may use is listed, so nothing that runs, writes or deletes (`-exec`, `-fprint`, `-delete`)
  find: (args, home, command) => {
    // a pattern outside quotes becomes the names of files, and a file may be called `-delete`
    if (PATTERN.test(command.replace(/'[^']*'|"[^"]*"/g, ''))) return null
    const first = args.findIndex((a) => a.startsWith('-'))
    const where = first < 0 ? args : args.slice(0, first)
    const tests = first < 0 ? [] : args.slice(first)
    for (let i = 0; i < tests.length; i++) {
      const test = tests[i] as string
      if (/^-(?:not|o|a|and|or|print)$/.test(test)) continue
      const value = tests[++i] ?? ''
      if (value.startsWith('-')) return null
      if (!Object.hasOwn(FIND_TESTS, test) || !FIND_TESTS[test]?.test(value)) return null
      if (/name$/.test(test) && (!plainPlace(value) || !ordinaryText(value, 60))) return null
    }
    // through the whole home folder is not one place
    if (where.length === 0 || where.length > 3 || where.some((n) => wideFolder(n, home))) return null
    return folders('looks for files in', where, home)
  },
  // a document a person reads: nothing that can run a script when it opens (no program, web page or address), and no `-a`
  open: (args, home) =>
    args.length === 1 && OPENS.test(args[0] as string) && ordinaryFile(args[0] as string)
      ? inside('opens', args[0] as string, home)
      : null,
  git: ([sub = '', ...args], _home, _command, gitRead) => {
    const look = Object.hasOwn(GIT_LOOKS, sub)
      ? GIT_LOOKS[sub]
      : gitRead && Object.hasOwn(GIT_LOOKS_READ, sub)
        ? GIT_LOOKS_READ[sub]
        : undefined
    return look?.(args) ?? null
  },
}
const FIND_TESTS: Readonly<Record<string, RegExp>> = {
  '-name': /^[\w*?. -]+$/,
  '-iname': /^[\w*?. -]+$/,
  '-type': /^[fd]$/,
  '-maxdepth': /^\d{1,2}$/,
  '-mindepth': /^\d{1,2}$/,
  '-mtime': /^\+?\d{1,4}$/,
  '-size': /^\+?\d{1,6}[ckMG]?$/,
}
const OPENS = /\.(?:pdf|jpe?g|png|gif|heic|webp|txt|rtf|md|csv|docx|xlsx|pptx)$/i
/** Folders in words, or null when one is no everyday folder. A name with an ending is more likely a file. A link is the Mac's to tell (`Card.seen`). */
function folders(before: string, names: Args | null, home: string | undefined): string | null {
  const words = names?.map((n) => {
    const place = PATTERN.test(n) || !plainPlace(n) || /\.\w+$/.test(n) ? null : placeOf(n, home)
    return place && place.base !== 'root' ? folderWords(place) : null
  })
  return words && !words.includes(null) ? `${before} ${list(words as string[])}` : null
}
/** One file under the owner's home or the agent's folder. */
function inside(before: string, name: string, home: string | undefined): string | null {
  // with a colon it can be an address, whose first part names the program that takes it; an app is a folder too
  const place =
    PATTERN.test(name) || !plainPlace(name) || /:|\.(?:app|workflow|bundle|pkg)\//i.test(name)
      ? null
      : placeOf(name, home)
  return place && place.base !== 'root' && place.parts.length > 0 ? `${before} ${fileWords(place)}` : null
}

/**
 * A version of the project, or a file of it: `main`, `HEAD~2`, `main..next`, `src/App.tsx`. Only plain letters, never a place outside the
 * project, and never `HEAD:.env`, which prints a whole file.
 */
const inProject = (a: string): boolean =>
  /^[A-Za-z0-9][\w./^~-]{0,120}$/.test(a) && plainPlace(a) && !a.split('/').includes('..')
/** Every option is one of `options`; what is left are versions or files of the project. */
const shows = (options: RegExp, words: string, most: number) => (args: Args) => {
  const cut = args.indexOf('--')
  const rest = args.filter((_, i) => i !== cut)
  const ok = rest.every((a, i) => (a.startsWith('-') && (cut < 0 || i < cut) ? options.test(a) : inProject(a)))
  return ok && rest.filter((a) => !a.startsWith('-')).length <= most ? words : null
}
const CHANGES = "shows what changed in the project's files"
const DIFF_OPTIONS =
  /^(?:-w|-[pu]|-U[0-5]|--(?:staged|cached|stat|shortstat|numstat|name-only|name-status|patch|no-color))$/
const LOG_OPTIONS =
  /^(?:-\d{1,4}|-n\d{1,4}|-p|--(?:oneline|graph|all|decorate|stat|shortstat|name-only|name-status|patch|no-merges|merges|reverse|no-color)|--max-count=\d{1,4}|--(?:since|until|after|before|author)=[\w .@-]{1,40})$/
type Look = (args: Args) => string | null
/** What git only shows. No option before the verb. A project's own settings can still make it more: that is the Mac's to say (`Card.seen`). */
const GIT_LOOKS: Readonly<Record<string, Look>> = {
  status: (args) =>
    args.every((a) => /^(?:-s|-b|-sb|--short|--branch|--porcelain)$/.test(a))
      ? 'shows which files of the project have changed'
      : null,
  // a name here would make a version
  branch: (args) =>
    args.every((a) => /^(?:-a|-r|-v|-vv|--(?:all|remotes|list|show-current|no-color))$/.test(a))
      ? "lists the project's versions"
      : null,
  config: (args) => (gitConfigLook(args) ? "looks up the name and address for the project's history" : null),
}
/**
 * These have words only after a Mac that says it read the project's settings (`git_looks`): an older one does not look. `switch` takes no
 * file names and refuses when it would overwrite unsaved work; `checkout` does neither, so it is not here.
 */
const GIT_LOOKS_READ: Readonly<Record<string, Look>> = {
  diff: shows(DIFF_OPTIONS, CHANGES, 6),
  show: shows(DIFF_OPTIONS, CHANGES, 1),
  log: (args) =>
    // `-n 5` says a number in two words
    shows(
      LOG_OPTIONS,
      "shows the project's history",
      3,
    )(args.filter((a, i) => !(a === '-n' && /^\d{1,4}$/.test(args[i + 1] ?? '')) && args[i - 1] !== '-n')),
  switch: ([name = '', ...rest]) =>
    rest.length === 0 && inProject(name) ? 'switches the project to another version of its files' : null,
}

export type CommandRead = {
  /** One sentence; '' when the command is one of the plain ones that only show something (permission-ordinary.ts): then the explanation may say it. */
  text: string
  /** Where it may put a file, for the warnings a file tool's path gets. */
  writes: string[]
  /** It starts something whose own work is not in the command: only steps of the project, or another program. */
  runs: false | 'project' | 'program'
}

/** Every step of the command is known to read and nothing else, but not every one has words. Never beside a finding (plain-call.ts). */
export const ONLY_READS = 'Only reads files'
/** Programs whose every option here only reads, with those options. The files they are given are looked at in `onlyReads`. */
const READERS: Readonly<Record<string, RegExp>> = {
  ls: /^-[aAlhtrS1RdFGpT]+$/,
  du: /^-[shkmcd\d]+$/,
  cat: /^-[nbs]+$/,
  head: /^-(?:[nc]?\d+|[nc])$/,
  tail: /^-(?:[nc]?\d+|[nc])$/,
  wc: /^-[lwcm]+$/,
}
/** They name no file, or only pass on what a pipe brings: nothing a sentence would have to say. */
const SILENT: ReadonlySet<string> = new Set(
  'pwd whoami date echo basename dirname which df sort uniq cut tr awk'.split(' '),
)
const silent = (words: Args, piped: boolean): boolean =>
  ordinaryPart(words, piped) && (SILENT.has(words[0] ?? '') || (piped && /^(?:cat|head|tail|wc)$/.test(words[0] ?? '')))

/** What a silent step looks up on the Mac, said when it stands beside a step that has words. The others only pass text on. */
const LOOKED_UP: Readonly<Record<string, string>> = {
  df: 'shows how much space is free',
  date: 'shows the date and time',
  pwd: 'shows which folder this is',
  whoami: 'shows your user name on this Mac',
  which: 'shows where a program is',
}
const lookedUp = (words: Args): string | undefined => {
  const [name = ''] = words
  if (asksVersion(words)) return `shows which version of \u201c${name}\u201d is on this Mac`
  return Object.hasOwn(LOOKED_UP, name) ? LOOKED_UP[name] : undefined
}

/** Where a `cd` leads, or null when that is not certain: only `&&` after it still says which folder the next step is in. */
function moveTo(args: Args, after: string, next: string | undefined, place: (n: string) => Place | null): Place | null {
  if (after === '||' || after === '|' || (next !== undefined && next !== '&&')) return null
  return args.length === 1 && plainPlace(args[0] as string) ? place(args[0] as string) : null
}

/**
 * Whether every step only reads, in the owner's home or the agent's folder and in no place that may hold a secret. What is not known is no.
 * `plainNames`: the Mac looked at what the patterns can bring.
 */
export function onlyReads(command: string, home: string | undefined, gitRead: boolean, plainNames: boolean): boolean {
  const parts = commandParts(command, true)
  let at: Place = { base: 'agent', parts: [] }
  let moved = false
  let reads = false
  for (const [i, { words, piped, after }] of (parts ?? []).entries()) {
    const [name = '', ...args] = words
    const place = (n: string) => placeOf(n, home, at)
    if (moved && after !== '&&' && after !== '|') return false
    if (name === 'cd') {
      const to = PATTERN.test(args[0] ?? '') ? null : moveTo(args, after, parts?.[i + 1]?.after, place)
      if (!to) return false
      at = to
      moved = true
      continue
    }
    if (silent(words, piped)) continue
    reads = true
    if (asksVersion(words)) continue
    const options = Object.hasOwn(READERS, name) ? READERS[name] : undefined
    if (options) {
      const names = split(
        args.filter((a, n) => !(/^-[nc]$/.test(args[n - 1] ?? '') && /^\+?\d+$/.test(a))),
        options,
        /^(?:ls|du)$/.test(name) ? 0 : 1,
        20,
      )
      const deep = name === 'du' || (name === 'ls' && args.some((a) => /^-\w*R/.test(a)))
      const known = (n: string): boolean => {
        const p = plainPlace(n) ? place(n) : null
        if (!p || p.base === 'root') return false
        // a pattern may bring any name; and nothing goes through the whole home folder
        return !(PATTERN.test(n) && !plainNames) && !(deep && p.base === 'home' && p.parts.length === 0)
      }
      if (!names || !(names.length > 0 ? names : ['.']).every(known)) return false
    } else if (name === 'find') {
      if (moved || !LOOKS.find?.(args, home, command, gitRead)) return false
    } else if (name === 'grep') {
      if (args.some((a) => PATTERN.test(a)) || !SAYS.grep?.(args, place, () => {})) return false
    } else if (name !== 'git' || !gitRead || args[0] === 'switch' || !LOOKS.git?.(args, home, command, gitRead))
      return false
  }
  return reads
}

/** A command in words, or null when any part of it can't be said. `tools`: the Mac found the tools `npx` names in the project itself. `gitRead`: it read the project's git settings. */
export function readCommand(
  command: string,
  home?: string,
  tools = false,
  gitRead = false,
  plainNames = false,
): CommandRead | null {
  const said = eachStep(command, home, tools, gitRead)
  if (said?.text || !onlyReads(command, home, gitRead, plainNames)) return said
  const looked = commandParts(command, true)?.flatMap(({ words }) => lookedUp(words) ?? []) ?? []
  return { text: `${[ONLY_READS, ...new Set(looked)].join(', then ')}.`, writes: [], runs: false }
}

/** What `ls` lists, beside other steps: a folder, or a name with an ending as what it is called. */
function listed(args: Args, at: Place, place: (n: string) => Place | null): string | null {
  const names = split(args, /^-[aAlhtrS1FGpTd]+$/, 0, 3)
  if (names?.length === 0) return at.base === 'root' ? null : `lists what is in ${folderWords(at)}`
  const words = names?.map((n) => {
    const p = PATTERN.test(n) || !plainPlace(n) ? null : place(n)
    if (!p || p.base === 'root') return null
    return /\.\w+$/.test(n) ? fileWords(p) : `what is in ${folderWords(p)}`
  })
  return words && !words.includes(null) ? `lists ${list(words as string[])}` : null
}

function eachStep(command: string, home: string | undefined, tools: boolean, gitRead: boolean): CommandRead | null {
  const parts = commandParts(command)
  if (!parts) return null
  const [name = '', ...args] = parts[0]?.words ?? []
  // nothing beside it: what stands before or after could change what it does or where
  const look = parts.length === 1 && Object.hasOwn(LOOKS, name) ? LOOKS[name]?.(args, home, command, gitRead) : null
  if (look) return { text: `${look.charAt(0).toUpperCase()}${look.slice(1)}.`, writes: [], runs: false }
  const said: string[] = []
  const writes: string[] = []
  let at: Place = { base: 'agent', parts: [] }
  let moved = false
  let other = false
  let named = false
  for (const [i, { words, piped, after }] of parts.entries()) {
    const [name = '', ...args] = words
    const place = (n: string) => placeOf(n, home, at)
    // after a `cd` that may not have worked, only `&&` still says which folder this is
    if (moved && after !== '&&' && after !== '|') return null
    if (name === 'cd') {
      const to = moveTo(args, after, parts[i + 1]?.after, place)
      if (!to) return null
      at = to
      moved = true
      continue
    }
    if (silent(words, piped)) {
      const looked = lookedUp(words)
      if (looked && !said.includes(looked)) said.push(looked)
      continue
    }
    named = true
    const npx = name === 'npx' && tools && CHECKERS.test(args[0] ?? '') && args.every(plainPlace)
    const clause = asksVersion(words)
      ? (lookedUp(words) as string)
      : npx
        ? `runs the project's own checking tool \u201c${args[0]}\u201d`
        : name === 'ls'
          ? listed(args, at, place)
          : ((name === 'git' && args[0] !== 'switch' ? LOOKS.git?.(args, home, command, gitRead) : null) ??
            (Object.hasOwn(SAYS, name) ? SAYS[name]?.(args, place, (p) => writes.push(p)) : null) ??
            null)
    if (clause === null) return null
    // a step of the project, unless what it is given or where it runs can bring in something else
    if (
      clause.startsWith('runs ') &&
      (at.base !== 'agent' || !clause.startsWith("runs the project's own ") || (npx && !args.slice(1).every(OWN_ARG)))
    )
      other = true
    if (!said.includes(clause)) said.push(clause)
  }
  const text = named ? said.join(', then ') : ''
  if (said.length > 3 || text.length > 300) return null
  return {
    text: text === '' ? '' : `${text.charAt(0).toUpperCase()}${text.slice(1)}.`,
    writes,
    runs: other ? 'program' : said.some((c) => c.startsWith('runs ')) ? 'project' : false,
  }
}
/**
 * A sentence that names the same place more than once says it once, in front. Only where every mention can go: the place of a quoted
 * name, or a look at what is in it. A name can hold the same words, so what stands in quotes is left alone.
 */
function placeOnce(sentence: string, place: string): string {
  const parts = sentence.split(/(\u201c[^\u201d]*\u201d)/)
  const mentions =
    parts
      .filter((_, i) => i % 2 === 0)
      .join('')
      .split(place).length - 1
  let taken = 0
  const short = parts.map((p, i) =>
    i % 2 === 1
      ? p
      : p.replace(new RegExp(`(what is|^) in ${place}`, 'g'), (all, before: string) => {
          taken++
          return before === '' ? '' : all
        }),
  )
  if (taken < 2 || taken !== mentions) return sentence
  const text = short.join('')
  return `In ${place}: ${text.charAt(0).toLowerCase()}${text.slice(1)}`
}
/** The home folder or the agent's own said once, and the agent's by its name where the Mac knows it (`Card.seen`). */
export function placesOnce(sentence: string, worksIn: string | undefined): string {
  const home = placeOnce(sentence, 'your home folder')
  const said = home === sentence ? placeOnce(sentence, AGENT_FOLDER) : home
  if (!ordinaryText(worksIn, 80)) return said
  return said
    .split(/(\u201c[^\u201d]*\u201d)/)
    .map((p, i) =>
      i % 2 === 1
        ? p
        : p
            .replaceAll(AGENT_FOLDER, `the folder \u201c${worksIn}\u201d`)
            .replaceAll(' where your agent works', ` in \u201c${worksIn}\u201d`),
    )
    .join('')
}
export const describeCommand = (...call: Parameters<typeof readCommand>): string | null =>
  readCommand(...call)?.text ?? null

/** Whether a search there goes through more than one folder of the owner's: their home, the top of the disk, or anything the home is in. */
export function wideFolder(path: unknown, home: string | undefined): boolean {
  const place = typeof path === 'string' ? placeOf(path, home) : null
  if (!place) return path !== undefined
  if (place.base !== 'root') return place.base === 'home' && place.parts.length === 0
  const own = (home ? partsOf(home) : null) ?? ['Users']
  return place.parts.every((p, i) => own[i] === p)
}

const SOURCE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|m|cs|php|scala|ex|exs|dart|lua|r|scss|less|sql|graphql)$/i
const DATA = /\.(?:json|jsonl|xml)$/i
/** Names that a tool looks for by itself: settings, build files, and what is run when something is installed, tested or started. */
const BY_ITSELF =
  /config|\.(?:conf|setup|hooks?|rc|service|workspace)\.|^(?:ci|cron\w*|startup|start|shutdown|finish|boot\w*|init|autorun\w*|autoexec\w*|daemon\w*|agents?|mcp|preload|(?:pre|post)(?:install|build|test|publish|pack|start|load)\w*|service|setup|conftest|sitecustomize|usercustomize|noxfile|fabfile|wscript|sconstruct|manage|__init__|__main__|gulpfile|gruntfile|gemfile|rakefile|guardfile|jakefile|build|make|install|deploy|release|nodemon|ecosystem|pm2|wdio|karma|protractor|cypress|jasmine|mocha|turbo|vercel|now|netlify|amplify|serverless|firebase|composer|bower|deno|nx|lerna|rush|biome|babel|angular|nest\w*|metro|craco|electron\w*|tslint|renovate|pom|web|logback|app|server|plugin|extension|vite|webpack|rollup|jest|vitest|playwright|eslint|prettier|tailwind|postcss|next|nuxt)(?:\.\w+)+$/i
/** The same words elsewhere in a name; a part of a screen (`ProjectList.tsx`) may have them. */
const SETS_UP = /settings|package|lock|manifest|workspace|project|launch|tasks|hooks?|permission|\brc\b/i
const RUNS_FROM =
  /^(?:s?bin|libexec|hooks|scripts?|tools|ci|node_modules|site-packages|dist-packages|vendor|plugins?|extensions?|add-?ons?|autoload|cron\w*|startup\w*|init\w*|library|applications)$/i
/** Where data lies, or how it is called: any other `.json` may be the settings of some tool. */
const DATA_PLACE =
  /^(?:src|data|datasets?|fixtures?|mocks?|samples?|examples?|locales?|i18n|translations?|content|assets|public)$/i
const DATA_NAME = /^(?:[\w-]*[_-])?(?:data|sample|example|fixture|mock)s?\.\w+$/i
/**
 * Whether a path names source (`source`) or data (`data`) of a program in an everyday folder, else null: settings, anything hidden, a build
 * or start file, a folder that programs are run from, and any place outside the owner's home. `App.tsx`, where an app's own screens start,
 * is source.
 */
export function programFile(path: string, home: string | undefined): 'source' | 'data' | null {
  const place = PATTERN.test(path) || !plainPlace(path) ? null : placeOf(path, home)
  const name = place?.parts.at(-1) ?? ''
  if (!place || place.base === 'root' || place.parts.length < 2) return null
  const above = place.parts.slice(0, -1)
  const kind = SOURCE.test(name) ? 'source' : DATA.test(name) ? 'data' : null
  if (!kind || (!/x$/.test(name) && SETS_UP.test(name))) return null
  if (BY_ITSELF.test(name) && !/^App\.[jt]sx$/.test(name)) return null
  if (kind === 'data' && !DATA_NAME.test(name) && !above.some((p) => DATA_PLACE.test(p))) return null
  // `hooks/useRota.ts` is a part of a screen, not something that runs by itself
  const screenPart = /^use[A-Z]\w*\.[jt]sx?$/.test(name)
  const runsFrom = (p: string) => RUNS_FROM.test(p) && !(screenPart && p === 'hooks')
  return !above.some(runsFrom) && controlFileFinds(path, 'writes').length === 0 ? kind : null
}

/** The command of a Bash call when that is all there is in it, else null. The hook binds a plain command as its text, the channel as JSON. */
export function commandOf(card: CardT): string | null {
  const r = permissionRequestOf(card)
  if (r?.tool_name !== 'Bash') return null
  if (!r.input_preview.trimStart().startsWith('{')) return r.input_preview
  try {
    const v = JSON.parse(r.input_preview) as Record<string, unknown>
    const known = Object.keys(v).every((k) => ['command', 'description', 'timeout', 'run_in_background'].includes(k))
    // a doubled key reads two ways
    return known && !hasDuplicateJsonKey(r.input_preview) && typeof v.command === 'string' ? v.command : null
  } catch {
    return null
  }
}
