// Which calls Talos recognises as ordinary, so that their code may go behind Details. The rule is turned round on purpose: a list of
// dangerous things can never be complete, so this is a short list of plain ones, and whatever is not on it keeps its code on the face
// of the card. When in doubt the answer is no: that costs one or two lines on the card and nothing else. Pure; read by the app from the
// call itself, so neither an explanation nor a forged field can turn it.
import { permissionVisibleText } from './permission.ts'
import { controlFileFinds } from './permission-seen.ts'

/** Names that point at passwords, keys and the like, in a path, a search or an address. */
export const SECRET_LIKE =
  /passw|passcode|passphrase|secret|credential|token|api[\s_-]?key|private[\s_-]?key|keychain|wallet|id_(?:rsa|dsa|ecdsa|ed25519)|recovery[\s_-]?(?:codes?|keys?|phrases?)|seed[\s_-]?phrase|(?<![a-z\d])pin(?:[\s_-]?codes?)?(?![a-z])|(?:^|[/\s'"])cookies(?:\.\w+)?(?=$|[/\s'"])|login[\s_-]?data|\.netrc|library\/messages|chat\.db|\.(?:pem|p12|pfx|key|kdbx|env|ovpn|jks|gpg)(?![a-z])/i
/** A folder or file whose name starts with a dot: settings of programs, sign-ins, histories. `.` and `..` are not. */
const DOT_PATH = /(?:^|[/\s=:])\.[^./\s]/
const LIBRARY = /(?:^|\/)Library(?:\/|$)/i
/** A place that is nobody's secret by its name: no password or key, no program's settings, not the Library. */
export const plainPlace = (path: string): boolean =>
  !SECRET_LIKE.test(path) && !DOT_PATH.test(path) && !LIBRARY.test(path)

/** `after`: the mark between this program and the one before it ('' for the first). */
type Part = { words: string[]; piped: boolean; after: string }
/**
 * The programs of a simple command line, and which a pipe feeds; null for anything a shell would do more with. `patterns`: a word may begin
 * with `*`, `?` or `[` too; it can become any name, also one that starts like an option, so only for a program whose options all just read.
 */
export function commandParts(command: string, patterns = false): Part[] | null {
  // a card's text has a mark where the call has a line break or a run of blanks (hook-render.ts): no part of a name, and what follows is a command of its own
  if (/[\u23CE\u240D\u27E8\u27E9]/.test(command)) return null
  if (command.length > 300 || permissionVisibleText(command) !== command) return null
  const text = command.replace(/(\s)2>(?:&1|\/dev\/null)(?=\s|$)/g, '$1')
  const parts: Part[] = [{ words: [], piped: false, after: '' }]
  // a run of plain characters, 'anything', "no $ ` \ !" or a space after a backslash, glued together; a word may not begin with * ? or [
  const word = /(?:[^\s'"\\$`|&;<>(){}#!]|'[^']*'|"[^"\\$`!]*"|\\ )+/y
  const joint = /&&|\|\||[|;]/y
  for (let at = 0; at < text.length; ) {
    if (text[at] === ' ') {
      at++
      continue
    }
    word.lastIndex = at
    joint.lastIndex = at
    const w = word.exec(text)?.[0]
    const j = w === undefined ? joint.exec(text)?.[0] : undefined
    if (w !== undefined) {
      if (!patterns && /^[*?[]/.test(w)) return null
      const read = w.replace(/'([^']*)'|"([^"]*)"|\\( )/g, '$1$2$3')
      // the shell opens up `~` only when it stands bare: in quotes it is a folder of that name, not the home folder
      if (read.startsWith('~') && !/^~[\w.-]*(?:\/|$)/.test(w)) return null
      parts.at(-1)?.words.push(read)
    } else if (j !== undefined) parts.push({ words: [], piped: j === '|', after: j })
    else return null
    at += (w ?? j ?? '').length
  }
  if (parts.length > 1 && parts.at(-1)?.words.length === 0) parts.pop()
  return parts.every((p) => p.words.length > 0) ? parts : null
}

/** Splits a simple command line into its programs with their words; null for anything a shell would do more with. */
export const commandWords = (command: string): string[][] | null => commandParts(command)?.map((p) => p.words) ?? null

const DOCUMENT =
  /\.(?:txt|md|markdown|csv|tsv|rtf|log|pdf|docx?|xlsx?|pptx?|pages|numbers|css|html?|jpe?g|png|gif|heic|webp|svg)$/i
/** A list of packages to install, whatever its ending. */
const PACKAGE_LIST =
  /(?:^|\/)(?:requirements|constraints|packages?|pipfile|gemfile|brewfile|cmakelists|extensions)[\w.-]*$/i
/** Whether a path names an everyday document in an everyday place: not a program's settings or a start-up file. */
export const ordinaryFile = (path: string): boolean =>
  DOCUMENT.test(path) &&
  !PACKAGE_LIST.test(path) &&
  plainPlace(path) &&
  controlFileFinds(path, 'writes').length === 0 &&
  permissionVisibleText(path) === path

type Args = readonly string[]
const isOption = (a: string) => a.startsWith('-')
/** Every option is one of `options`; what is left are at most `most` operands. */
const plainArgs = (args: Args, options: RegExp, most = 50): boolean =>
  args.every((a) => !isOption(a) || options.test(a)) && args.filter((a) => !isOption(a)).length <= most
const PATTERN = /[*?[]/
/** Shows only what a pipe brings: a command that names a file it opens keeps its code, because no sentence of Talos's names that file. */
const fed =
  (options: RegExp) =>
  (args: Args, piped: boolean): boolean =>
    piped && plainArgs(args, options, 0)
/** The same for `head -n 5` and `tail -c 20`: the number is a count, not a file. */
const ends = (args: Args, piped: boolean): boolean =>
  fed(/^-(?:[nc]?\d+)$/)(/^-[nc]$/.test(args[0] ?? '') && /^\+?\d+$/.test(args[1] ?? '') ? args.slice(2) : args, piped)
const writesPlainly = (args: Args): boolean =>
  controlFileFinds(args.join(' '), 'names').length === 0 && args.every(plainPlace)

/** Lists only: nothing that prints what is in files. */
const GIT_LOOK =
  /^(?:-\d+|-[svar]|-sb|-n\d*|--(?:oneline|stat|graph|all|name-only|name-status|short|show-current|porcelain))$/
/** Whether what follows `git config` only looks up the name or the address for the project's history. Another setting can hold a password. */
export const gitConfigLook = (args: Args): boolean => /^(?:--get )?user\.(?:name|email)$/.test(args.join(' '))
const GIT: Readonly<Record<string, (args: Args) => boolean>> = {
  config: gitConfigLook,
  status: (a) => !a.includes('-v') && plainArgs(a, GIT_LOOK, 0), // -v shows what is in the files
  branch: (a) => plainArgs(a, GIT_LOOK, 0),
  log: (a) => plainArgs(a, GIT_LOOK) && !a.some((x) => !plainPlace(x) || PATTERN.test(x)),
}

const NONE = /^$/
const PROGRAMS: Readonly<Record<string, (args: Args, piped: boolean) => boolean>> = {
  ls: (a) => plainArgs(a, /^-[aAlhtrS1RdFGpT]+$/),
  pwd: (a) => a.length === 0,
  whoami: (a) => a.length === 0,
  date: (a) => a.every((x) => x.startsWith('+')),
  echo: () => true,
  basename: (a) => plainArgs(a, NONE),
  dirname: (a) => plainArgs(a, NONE),
  which: (a) => plainArgs(a, /^-a$/),
  du: (a) => plainArgs(a, /^-[shkmcd\d]+$/),
  df: (a) => plainArgs(a, /^-[hHkm]+$/),
  cat: fed(/^-[nbs]+$/),
  head: ends,
  tail: ends,
  wc: fed(/^-[lwcm]+$/),
  sort: fed(/^-[rnuhVfb\d,.k]+$/),
  uniq: fed(/^-[cdui]+$/),
  cut: fed(/^-[dfcbs]/),
  // its words are sets of characters, not files
  tr: (a, piped) => piped && plainArgs(a, /^-[dscC]+$/, 2),
  awk: (a, piped) => /^\{ ?print \$\d+(?:, ?\$\d+)* ?\}$/.test(a[0] ?? '') && a.length === 1 && piped,
  mkdir: (a) => plainArgs(a, /^-p$/) && writesPlainly(a),
  git: ([sub, ...rest]) => sub !== undefined && Object.hasOwn(GIT, sub) && (GIT[sub]?.(rest) ?? false),
}

/**
 * Programs that, asked for their version and nothing else, print it and stop, with the short forms of the question. Not `yarn`, `pnpm`, `cargo`
 * and the like: there a file of the project can choose what answers, and bring it from the internet first.
 */
const VERSIONED: Readonly<Record<string, RegExp>> = {
  ...Object.fromEntries('git swift clang gcc cc brew ffmpeg'.split(' ').map((n) => [n, /^--version$/])),
  ...Object.fromEntries('make node npm bun ruby perl php'.split(' ').map((n) => [n, /^(?:--version|-v)$/])),
  ...Object.fromEntries('python python3 pip pip3 curl'.split(' ').map((n) => [n, /^(?:--version|-V)$/])),
}
/** `make --version`: nothing else in the command, so there is nothing it could run. */
export const asksVersion = (words: readonly string[]): boolean =>
  words.length === 2 &&
  Object.hasOwn(VERSIONED, words[0] ?? '') &&
  VERSIONED[words[0] as string]!.test(words[1] as string)

/** Whether one program with its words is on the short list above. `piped`: it reads what the one before it writes. */
export const ordinaryPart = ([name = '', ...args]: readonly string[], piped: boolean): boolean =>
  asksVersion([name, ...args]) || (Object.hasOwn(PROGRAMS, name) && (PROGRAMS[name]?.(args, piped) ?? false))

/** Whether every program in the command and every word given to it is on the short list above. */
export const ordinaryCommand = (command: string): boolean =>
  commandParts(command)?.every((p) => ordinaryPart(p.words, p.piped)) ?? false

export const RUNS_FIND = 'This file can run as a program.'
const RUNNABLE_NAME =
  /\.(?:sh|bash|zsh|command|tool|terminal|scpt|scptd|applescript|workflow|jar|pkg|dylib|desktop|service)$|\.(?:app|workflow|action|prefpane|bundle)\/|(?:^|\/)s?bin\/[^/]+$/i
const PACKAGE_SCRIPT = /"(?:scripts|(?:pre|post)\w+|prepare|install|bin)\\?"\s*:/
/** Whether a file that is written can run later: by its name or folder, a program's first line, or the scripts of a package file. */
export const runnableFile = (path: string, content = ''): boolean =>
  RUNNABLE_NAME.test(path) ||
  /^\ufeff?#!/.test(content) ||
  (/(?:^|\/)package\.json$/i.test(path) && PACKAGE_SCRIPT.test(content))
