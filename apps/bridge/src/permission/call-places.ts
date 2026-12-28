// Where the names in a call really lead: links followed to the file behind them, and whether `npx <tool>` runs a tool the project
// already has. Reads the disk a little and changes nothing; whatever can't be told counts as the worse case.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, normalize, resolve } from 'node:path'
import { commandParts, ordinaryFile, plainPlace } from '@talos-app/protocol'

/** A name in a call as a whole path; undefined when the folder it starts from is not known. */
export function wholePath(name: string, cwd: string | undefined, home: string): string | undefined {
  if (name === '~' || name.startsWith('~/')) return join(home, name.slice(1))
  return isAbsolute(name) ? normalize(name) : cwd === undefined ? undefined : resolve(cwd, name)
}

function refusedButNoLink(code: string, path: string): boolean {
  if (code !== 'EPERM' && code !== 'EACCES') return false
  try {
    return !lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

export const isFolder = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false // not there, or below a plain file
  }
}

/** Where an absolute path leads, part by part as the system goes: links followed, `..` taken after them. undefined: can't be told. */
export function landsAt(path: string): string | undefined {
  const parts = path.split('/')
  let at = '/'
  for (let links = 0; parts.length > 0; ) {
    const part = parts.shift() as string
    if (part === '..') at = dirname(at)
    if (part === '' || part === '.' || part === '..') continue
    const next = join(at, part)
    try {
      const target = readlinkSync(next)
      if (++links > 40) return undefined
      if (isAbsolute(target)) at = '/'
      parts.unshift(...target.split('/'))
    } catch (e) {
      // not a link, not there, or a single name too long to be there (a whole path that is too long may still be there);
      // where reading is refused, the entry itself says whether it is a link
      const code = (e as NodeJS.ErrnoException).code ?? ''
      const absent =
        ['EINVAL', 'ENOENT', 'ENOTDIR'].includes(code) || (code === 'ENAMETOOLONG' && Buffer.byteLength(part) > 255)
      if (!absent && !refusedButNoLink(code, next)) return undefined
      at = next
    }
  }
  return at
}

const within = (path: string, folder: string): boolean =>
  `${path.toLowerCase()}/`.startsWith(`${folder.toLowerCase().replace(/\/+$/, '')}/`)

/**
 * The places a name leads to other than the one it says, read both ways (`..` before and after the links). The agent's folder, the home
 * folder and the system's temporary folders count as said where they really are.
 */
export function elsewhere(
  name: string,
  from: string | undefined,
  cwd: string | undefined,
  home: string,
): (string | undefined)[] {
  const raw =
    name === '~' || name.startsWith('~/')
      ? `${home}${name.slice(1)}`
      : isAbsolute(name)
        ? name
        : from === undefined
          ? undefined
          : `${from}/${name}`
  if (raw === undefined) return []
  const written = resolve(raw)
  let said = written
  for (const root of [cwd, home, '/tmp', '/var']
    .filter((r): r is string => !!r && within(written, r))
    .sort((a, b) => b.length - a.length)) {
    // a folder that is itself a link counts only when its real place is as plain as its written one
    const real = landsAt(root)
    if (real === undefined || (plainPlace(root) && !plainPlace(real))) continue
    said = join(real, written.slice(root.length))
    break
  }
  return [landsAt(raw), landsAt(written)].filter((to) => to?.toLowerCase() !== said.toLowerCase())
}

export type Leads = 'away' | 'writes' | 'unknown' | 'untold' | undefined

/** What a name that is read leads to: `away` to a place that is not plain; `untold` when that can't be told; `unknown` when its start is not known. */
export function leads(
  name: string,
  from: string | undefined,
  cwd: string | undefined,
  home: string,
  other: (to: string) => boolean = () => false,
): Leads {
  if (from === undefined && wholePath(name, from, home) === undefined) return 'unknown'
  const to = elsewhere(name, from, cwd, home)
  if (to.some((t) => t !== undefined && (!plainPlace(t) || other(t)))) return 'away'
  return to.includes(undefined) ? 'untold' : undefined
}

/** The programs of a simple command with the folder each runs in (`cd` followed); [] when it is no simple command. `patterns`: as commandParts reads them. */
export function programs(
  command: string,
  cwd: string | undefined,
  home: string,
  patterns = false,
): { words: string[]; cwd: string | undefined }[] {
  let at = cwd
  return (commandParts(command, patterns) ?? []).map(({ words }) => {
    // `cd -` and options lead to a folder that is not known here
    if (words[0] === 'cd') at = words[1]?.startsWith('-') ? undefined : wholePath(words[1] ?? '~', at, home)
    return { words, cwd: at }
  })
}

/** Programs whose words are no files, and programs whose first word is a verb or a search text. */
const NO_FILES = /^(echo|pwd|whoami|date|which|tr|awk|npm|pnpm|yarn|bun|brew|pip|pip3|gem|cargo)$/
const VERB_FIRST = /^(git|npx|grep)$/

/** The folders a command runs in: the agent's own, and each one `cd` goes to. */
export const commandFolders = (command: string, cwd: string | undefined, home: string): (string | undefined)[] => [
  cwd,
  ...programs(command, cwd, home, true).map((p) => p.cwd),
]

const PATTERN = /[*?[]/
/**
 * Whether the command has patterns and every name one of them can bring is plain: no link, nothing that reads like a secret. All names of
 * the folder are looked at, not only those that match; one the shell leaves out (a leading dot) is not. A folder that can't be read is a no.
 */
export function plainNames(command: string, cwd: string | undefined, home: string): boolean {
  const patterns = programs(command, cwd, home, true).flatMap(({ words: [program, ...args], cwd: from }) =>
    // what `find` is given in quotes is its own to read (protocol permission-words.ts)
    program === 'find' ? [] : args.filter((w) => PATTERN.test(w)).map((w) => wholePath(w, from, home)),
  )
  return (
    patterns.length > 0 &&
    patterns.every((path) => {
      if (path === undefined || PATTERN.test(dirname(path))) return false
      try {
        const all = readdirSync(dirname(path), { withFileTypes: true })
        return all.every((e) => e.name.startsWith('.') || (plainPlace(e.name) && !e.isSymbolicLink()))
      } catch {
        return false
      }
    })
  )
}

/** What the names in a simple command lead to. `target`: a place that a copy or a move must not reach through a link. */
export function commandLeads(
  command: string,
  cwd: string | undefined,
  home: string,
  target: (to: string) => boolean,
): Leads[] {
  return programs(command, cwd, home, true).flatMap(({ words: [program = '', ...args], cwd: from }) => {
    const names = args.flatMap((w, at) => (w.startsWith('-') || w.length > 1000 ? [] : [{ w, at }]))
    // `cp` and `mv` put a file at the last name, or in it under its own name when that is a folder
    const last = /^(cp|mv)$/.test(program) && names.length > 1 ? (names.at(-1)?.w as string) : undefined
    const written =
      last === undefined
        ? []
        : [last, ...names.slice(0, -1).map(({ w }) => `${last.replace(/\/+$/, '')}/${basename(w)}`)]
    const writes = written.map((w): Leads => {
      const found = leads(w, from, cwd, home, target)
      return found === 'away' ? 'writes' : found
    })
    const reads = names.map(({ w, at }, i): Leads => {
      // an everyday document's name has to end at an everyday document; for `open`, which starts it, at one of the same kind
      const other = (to: string) =>
        /^(open|cat|head|tail|wc)$/.test(program) &&
        ordinaryFile(w) &&
        !(ordinaryFile(to) && (program !== 'open' || extname(to).toLowerCase() === extname(w).toLowerCase()))
      const found = leads(w, from, cwd, home, other)
      // a number is a file name too, unless it is the count of `head -n 5` or `tail -c 20`
      const count = /^(head|tail)$/.test(program) && /^-[nc]$/.test(args[at - 1] ?? '') && /^\+?\d+$/.test(w)
      const shares = program === 'git' && /^(commit|push|pull|fetch)$/.test(args[0] ?? '')
      const noName = NO_FILES.test(program) || (i === 0 && VERB_FIRST.test(program)) || shares || count
      return found === 'unknown' && noName ? undefined : found
    })
    // a whole tree copied into a folder that is there may go through links inside it, which are not walked
    const into =
      program === 'cp' && args.some((a) => /^-\w*[rRa]/.test(a)) ? wholePath(last ?? '', from, home) : undefined
    return [...reads, ...writes, last !== undefined && into !== undefined && isFolder(into) ? 'untold' : undefined]
  })
}

const NPX = /^(npx|bunx|pnpx)$/
const PACKAGE_RUNNER = /\b(npx|bunx|pnpx|uvx|npm|pnpm|yarn|bun)\b/
const PACKAGE_OF: Readonly<Record<string, string>> = {
  tsc: 'typescript',
  playwright: '@playwright/test',
  biome: '@biomejs/biome',
}

/** Whether the project around `folder` has the tool: in its node_modules, or named in its package.json. */
function projectHas(tool: string, folder: string): boolean {
  let at = folder
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(at, 'node_modules', '.bin', tool))) return true
    try {
      const file = join(at, 'package.json')
      if (statSync(file).size < 1_000_000) {
        const p = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, unknown> | undefined>
        const names = [tool, ...(Object.hasOwn(PACKAGE_OF, tool) ? [PACKAGE_OF[tool] as string] : [])]
        if (names.some((n) => Object.hasOwn({ ...p.dependencies, ...p.devDependencies }, n))) return true
      }
    } catch {
      // none here, or not readable: the folder above may have one
    }
    const up = dirname(at)
    if (up === at) break
    at = up
  }
  return false
}

/** Whether every `npx` in the command runs a tool its project already has, named plainly: no option, version or address. */
export function runsProjectTools(command: string, cwd: string | undefined, home: string): boolean {
  const all = programs(command, cwd, home)
  // any other way to a package (a wrapper, `npm exec`, a quoted script) keeps "installs"
  const other = ({ words }: { words: string[] }) =>
    words.some((w, i) => PACKAGE_RUNNER.test(w) && !(i === 0 && NPX.test(w)))
  if (all.some(other)) return false
  const runs = all.filter(({ words }) => NPX.test(words[0] ?? ''))
  return (
    runs.length > 0 &&
    runs.every(({ words, cwd: from }) => {
      const tool = words[1] ?? ''
      return from !== undefined && /^[a-z][\w-]*$/.test(tool) && projectHas(tool, from)
    })
  )
}
